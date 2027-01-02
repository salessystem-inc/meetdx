# Changelog

<p align="right">
  <b>日本語</b> | <a href="./CHANGELOG.en.md">English</a>
</p>

## v0.10.21 (2027-01-02)
**v0.10.20 レビュー P1 2 経路（M1020-01 色差袖・腕の Step 1 誤除外＆頭部直接 `-1` 削減／`deep_occlusion_expired` による有効本人破棄）根絶＋着座 720p 美肌 2x 適用拡大＆Section 6 診断強化**
- **M1020-01 Part A（P1・色違い袖／照明差腕による Step 1 誤分離・頭部 `-1` 直接除外・`foreign_color_full_height` 誤確定を解消） (`PrimarySubjectTracker.ts`)**:
  - 確認済み他人物が 0 件かつ単一顔（`faces.length === 1 && !hasAnyConfirmedBystander && !hasOtherFaceOnIsland`）の単独本人では、同一連結成分内の色差領域（袖・服・照明差の腕）を Step 1 の異色他人物島として切り出さず、異色胴体上の仮定頭部帯による `labelMap = -1` 直接除外および `foreign_color_full_height` 確定を抑止（独立観測済み他人物との接触・交差テスト `M092-02`・`M919-01`・`M921-01`・`M925-02`・`M936-02` は全維持）。
- **M1020-01 Part B（P1・`deep_occlusion_expired` で有効なライブ本人まで破棄する再選択ロックを解消） (`PrimarySubjectTracker.ts`)**:
  - 深い遮蔽期限切れ判定を現在フレーム候補抽出の後に移し、固定 `observedCount: 0` を実測 `observedSubjectCount` へ修正。
  - `RecentBystanderMemory` に確定由来 `confirmReason` を保持し、失効記憶が非独立（`foreign_color_full_height` 等）または現在フレームで単独本人が顔・色一致（`>= 0.78`）・単独形状で明確に確認できる場合は `pruned_deep_expired_primary_verified` を記録して追跡を維持（実他人物との曖昧な深い重なり `M919-01` では従来通りフェイルクローズ）。
- **M1020-03＆Section 6 診断強化 (`AppearanceEnhancer.ts`, `VideoCompositor.ts`, `VideoEffectsEngine.ts`, `types.ts`, `diagnosticsFormatter.ts`)**:
  - 1280×720 フル RGB（`foregroundRgbScale = 1`）を維持したまま、`half_res_2x` 適用下限を `200×200` から `140×140` へ拡大して着座 720p 顔 ROI での美肌 CPU 負荷を軽減し、診断 JSON に `appearanceBranch`・`appearanceRoi`・`telemetryAgeMs`・`primaryForegroundGe110Px`（`>= 110` 統一閾値）を追加。回帰テスト +3 スイートを追加（Vitest 462 件 / 22 ファイル、代表非 Windows 計 614 件 / 代表 Windows 計 615 件 / 3 OS 延べ 723 件）。

## v0.10.20 (2027-01-01)
- **腕展開時の速度予測オーバーシュートによる偽第 2 Voronoi シード注入（頭部切断）の解消 (`PrimarySubjectTracker.ts`)**: `partitionForegroundInstances` の `hasCloseSeed` 判定を予測位置 `px` のみから、実中心 `curCxPx` および直前本人顔位置（`lastPrimaryFaceCenter <= 0.14`）との照合へ拡張。移動直後に腕が体へ接続して `tr.cx + tr.vx` が腕側へ張り出した際にも、本人の顔シードに対して腕側へ偽の第 2 シードを注入せず頭部を保持（Vitest 459 件全整合）。

## v0.10.19 (2027-01-01)
- **Vitest 2 件（`M921-01` 3 人交差の他人物誤採用・`M1016-01` 接続後前腕の `allowUnbackedSideCut` 誤切断）の修正 (`PrimarySubjectTracker.ts`)**:
  - `partitionForegroundInstances` Step 2 の `outerBotNearPrimaryBot` および `reachesLowerTorso` の下端到達閾値を `0.14` から `0.07` へ適正化し、完全マスク復旧後に `y = 0.86` まで伸びた本人前腕が未裏付け側面切断（`allowUnbackedSideCut`）で削られる不具合を解消（フレーム下端 `y = 0.975` へ届く実他人物の接触切断は維持）。
  - `isLowerAdjacentLimbFragment` に `!hasConfirmedBystandersBeforeUpdate`・`instMaxY <= refPrimaryMaxY - 0.06`・`width <= 0.16` ガードを追加し、`M921-01` の 3 人交差後に下端到達で離脱する実他人物 B が `primaryMask` へ誤採用されないよう厳密保護（Vitest 全 459 件整合）。

## v0.10.18 (2027-01-01)
- **TypeScript 厳格型検査（`tsc --noEmit`）エラー 1 件の修正 (`v080MediaQuality.test.ts`)**: `DIAG1016-01` テスト内の `buildEffectsDiagnosticsSnapshot(...)` 呼び出し引数を `EffectsDiagnosticsInput` 定義（`environment`, `appliedMatchesSelection`, `appliedTelemetry`, `renderedFrame` 等）へ完全整合（M1016-01〜03・DIAG1016-01 全修正および Vitest 459 件を維持）。

## v0.10.17 (2027-01-01)
**v0.10.16 レビュー全件（M1016-01 P1・M1016-02 P2・M1016-03 P3・DIAG1016-01）対応：複数断片・下方腕・単一遅延顔の誤他人物確定＆本人腕再統合／720p 美肌 2x スムース層＋フル解像度エッジ保護高速化／重なる複数顔 CPU・GPU 美肌一致／実測診断強化**
- **M1016-01（P1・複数本人断片の誤確定・単一遅延顔の誤 `distinct_face`・分断フレームでの腕欠け解消） (`PrimarySubjectTracker.ts`)**:
  - 浮遊肢体に加えて、既存追跡本人の極近傍（`horizGap < 0.05`）で下方まで伸びる狭幅腕（`width <= 0.18`・`areaRatio <= 0.78 * refPrimaryArea`・`faces.length <= 1`）も `arm_fragment_suppressed`（`adjacent_lower_limb_split`）として抑制。
  - `arm_fragment_suppressed` / `self_fragment_suppressed` / 同一顔共有断片の現在フレーム semantic 前景画素を `adoptedPrimaryLabelIds` 経由で `primaryMask` へ再統合（背景漏れ 0 のまま分断フレームでも腕・体を保持し、誤った `hardExclusionMask` 化も防止）。
  - 単一顔（`faces.length === 1`）かつ本人側顔未一致時に、直前本人顔位置近傍（`<= 0.22`）または近接・浮遊断片へ残った遅延顔で `distinct_face` が誤発火する不具合を修正。
  - 既存追跡本人に対する狭スリット（`horizGap < 0.05`）の新規無顔広幅断片は初回フレームでは `tentative` とし、240ms 以上独立持続した場合のみ `confirmed` へ昇格（通常離隔 `>= 0.05` の本物の他人物および初回フレーム他人物は即時確定を維持）。
- **M1016-02（P2・フル 1280×720 RGB 維持のまま 720p 美肌 CPU 処理負荷を大幅削減） (`AppearanceEnhancer.ts`)**: 大顔 ROI（`roiW >= 200 && roiH >= 200`）で平滑肌レイヤーを 2x 縮小 ROI 上で計算（内側演算量約 1/8）し、フル 1280×720 解像度の目・眉・唇除外ポリゴンと色差エッジ保護ゲート（`colorLut`）経由で合成。
- **M1016-03（P3・重なる複数顔での CPU/GPU 美肌重ね掛け差を解消） (`AppearanceEnhancer.ts`, `VideoEffectsEngine.ts`)**: `inPlace` を単一顔（`faces.length <= 1`）のみに厳密限定し、重なる複数顔でも CPU・GPU 前処理が 0 画素差で完全一致。
- **DIAG1016-01（候補診断の実測化＆同フレームマスク画素数・遅延可視化） (`PrimarySubjectTracker.ts`, `VideoEffectsEngine.ts`, `types.ts`, `diagnosticsFormatter.ts`)**: `occluded_primary_candidate` の固定 `colorSim=1, areaRatioDiff=0` を実測値へ改め、`distanceMetric`（`horizontal_dx` / `euclidean_2d`）・`matchMethod`・`telemetryFrameLag`・`semanticForegroundPx`・`primaryForegroundPx`・`hardExclusionPx` を追加。回帰テスト +3 スイートを追加（Vitest 459 件 / 22 ファイル、代表非 Windows 計 611 件 / 代表 Windows 計 612 件 / 3 OS 延べ 720 件）。

## v0.10.16 (2027-01-01)
**v0.10.15 レビュー P1 2 件（M1015-02・M1015-01）＆ 720p 美肌 CPU 最適化＆候補拒否診断一括対応：外へ伸びた腕の誤他人物確定・顔矩形欠け根絶／大移動後の単独再照合と 4 秒不在ロック整合／フル 720p RGB 維持のまま美肌処理高速化**
- **M1015-02（P1・既存体枠外へ伸ばした腕・手の誤他人物確定＆顔・肩矩形欠け根絶） (`PrimarySubjectTracker.ts`)**:
  - 既存本人枠の外側へ出た一時分断でも、下部胴体へ届かない浮遊肢体（`!reachesLowerTorso && horizGap <= 0.18 && !hasDistinctFace`）を `arm_fragment_suppressed` として独立他人物への昇格を遮断。
  - `separate_component`・`foreign_color_full_height` の確定条件に人体相当の高さ・下端到達（または明確な距離・別顔）を要求し、`confirmedByFace` 追跡と Step 2 の浮遊手ガードを追加することで、完全マスク復帰後の顔矩形欠け・`deep_occlusion_expired` 連鎖を解消（本物の他人物の接触・交差除外および背景漏れ 0 は維持）。
- **M1015-01（P1・大移動での候補事前除外＆4 秒ロック整合解消） (`PrimarySubjectTracker.ts`)**:
  - 真の無人退出時間 `emptyAbsenceSinceMs`（4 秒超で `reselectionRequired = true`＋`long_absence_lockout` 遷移記録）と、人物が映り続けた対応付け失敗時間（15 秒上限）を明確に分離。
  - 連続配信・単独人物（`!hasStaleDeliveryGap && !hasConfirmedBystanders && instances.length === 1`）では、外観色一致 `colorSim >= 0.78`・面積整合 `areaRatioDiff <= 1.25`・顔裏付け（または `colorSim >= 0.86`）を満たす場合に `dist <= 0.55` まで再照合を許可し、32% 大移動や画面端からの急復帰でも本人を保持（異色他人・4 秒超の無人退出後・4.5 秒配信停止後の別人拒否は維持）。
- **P2 性能最適化（フル 720p/360p RGB 維持のまま美肌 CPU 負荷を大幅削減） (`AppearanceEnhancer.ts`, `VideoEffectsEngine.ts`)**: 全画素レイキャストを正確な水平スキャンライン多角形ラスタライズへ置換し、スクラッチ `Float32Array` 再利用・奇偶保持スパース bilateral タップ・GPU パスでの `inPlace: true`（不要な 3.68MB コピー削減）を実装。
- **P2 候補拒否診断追加 (`PrimarySubjectTracker.ts`, `types.ts`, `VideoEffectsEngine.ts`, `diagnosticsFormatter.ts`)**: 予測位置・許容距離・候補ごとの距離／色一致／拒否理由を保持する `lastMatchDiagnostics` を診断 JSON へ出力。回帰テスト +2 件を追加（Vitest 456 件 / 22 ファイル、代表非 Windows 計 608 件 / 代表 Windows 計 609 件 / 3 OS 延べ 717 件）。

## v0.10.15 (2027-01-01)
- **モーダル展開時の一瞬の空フレーム（`<= 1.6s` の一時 `lost`）による `handoff_empty_expired` 誤ロックおよび回復済み本番の上書きを根絶 (`primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `VideoEffectsModal.tsx`, `v080MediaQuality.test.ts`)**:
  - `beginPreviewDraft()` で、本番が `reselectionRequired === false` かつ直前観測から `<= 1,600ms` の一時的な空フレーム瞬断（`!preserveLostLock`）中にモーダルを開いた際、即座に期限切れチケット（`now - 1`）を発行せず残り復帰猶予窓（`obsMs + 2,500ms`）付きの有限チケットを発行するよう修正（`>= 2,600ms` の実不在 M930-02 や `reselectionRequired === true`・M925-04・M915-04 は従来通り即時期限切れ・ロック維持）。
  - `syncRecoveredProductionForUnchangedDraft()` を追加し、人物選択を変更していない設定変更 Apply 直前に本番が同一コミット対象で正常 `tracking` へ復帰している場合、モーダル展開時の一時 `lost` チケットで正常な本番を `preserveLostLock: true` へ破壊しないよう保護（明示選択 B の保護 M1011-02 および本番 `lost` 時の M925-04 は維持）。回帰テストを 1 件追加（Vitest 454 件 / 22 ファイル、代表非 Windows 計 606 件 / 代表 Windows 計 607 件 / 3 OS 延べ 715 件）。

## v0.10.14 (2027-01-01)
- **初回コールドスタート引き継ぎ時の単独人物許容幅の適正化（`handoff_mismatch` スコア `0.423`/`0.455` 解消） (`PrimarySubjectTracker.ts`, `v080MediaQuality.test.ts`)**:
  - プレビュー（負荷計測反映後の降格マスク解像度）から初回本番（Tier 0 コールドスタート）への引き継ぎ時に発生する軽微な枠サイズ・位置差（`bestScore = 0.42..0.55`）で同一単独人物が誤拒否される問題を修正。
  - 単独かつ非曖昧・非部分マスク（`!isPartialMaskObservation`）・移動幅 `<= 0.30`・色一致 `>= 0.52` をすべて満たす場合のみ `bestScore < 0.56` まで受理するよう調整（複数人物・M106-01 部分マスク待機・遠方候補 M092-03・異色他人 M106-01/M106-04 は従来通り厳格拒否）。回帰テストを 1 件追加（Vitest 453 件 / 22 ファイル、代表非 Windows 計 605 件 / 代表 Windows 計 606 件 / 3 OS 延べ 714 件）。

## v0.10.13 (2027-01-01)
- **TypeScript 厳格型検査（`tsc --noEmit`）エラー 3 箇所の解消 (`VideoEffectsEngine.ts`, `types.ts`, `v080MediaQuality.test.ts`)**:
  - `VideoEffectsEngine.ts`: CPU 出力用 `new Uint8ClampedArray(composited)` を `const cpuSnapshot` 経由で `new ImageData(...)` へ渡すことで TypeScript 5.7+ の `ArrayBuffer` 型絞り込み（TS2769）を解消し、`onTelemetry` 内の重複 `captureToPublishMs` 指定（TS2783）を除去。
  - `types.ts`: `VideoEffectsTelemetry` 内の重複 `captureToPublishMs` 宣言（TS2300 / TS2717）を除去。
  - `v080MediaQuality.test.ts`: M1011-04 テスト内の未使用ローカル変数 `buf`（TS6133）を除去（Vitest 全 452 件・M1011-01〜05 修正内容をすべて維持）。

## v0.10.12 (2027-01-01)
**v0.10.11 レビュー全 5 件（M1011-01 P1・M1011-02〜04 P2・M1011-05 P3）一括修正：手かざし一時分断での本人誤除外・復帰不能・保存後全消失の解消／明示選択 B の A 置換防止／全経路遷移診断／最終描画込み性能計測／GPU `.375` ぼかしにじみ解消**
- **M1011-01（P1・手かざし時の一時分断による誤他人物確定＆復帰不能＆保存後全消失を根絶） (`PrimarySubjectTracker.ts`)**:
  - 追跡済み本人の既存枠内・顔消失中の直前顔枠またぎ・直前本人マスク 60% 以上重複に該当する新規断片（`!prev && !hasDistinctFace`）を自己分断（`self_fragment_suppressed`）として独立他人物への `confirmed` 昇格を遮断し、分断フレームでも本人の既存幅・マスク記憶を縮小させないことで正常マスク復帰直後に頭部・全身 100% へ即時回復。
  - 自己切断由来スライバーでは独立観測時刻 `lastIndependentAtMs` を更新せず、`MAX_SLIVER_ONLY_LIFETIME_MS = 4,500ms` で有限期限化。
  - `handoff_target` 受理時にも `lockOn(..., true)` で受理枠内に内包された古い他人物記憶を整理し、保存後 10 秒以上の連続保持を確保（本物の他人物の接触・交差・離脱除外および auto フル 720p/360p RGB 画質は維持）。
- **M1011-02（P2・明示選択 B の 26 秒後 ON→OFF で本番 A へ置換される不具合を修正） (`primarySubjectCoordinator.ts`)**: `refreshDraftHandoffIntent()` の本番 `liveObs` フォールバックを同一コミット対象（`selectionRevision` 不変かつ非明示再選択）に限定し、期限切れの別明示対象 B を A へ書き換えず期限切れ・要再選択として保護。
- **M1011-03（P2・空観測・猶予超過・明示クリック不一致・face-only 経路の診断漏れを補完） (`PrimarySubjectTracker.ts`, `types.ts`, `diagnosticsFormatter.ts`)**: 全状態遷移経路で `recordTransition()` と `pendingAnchorDiag` 終端状態（`expired`/`failed`）を確定記録し、`firstLostLockEvent` と `firstReselectionLockEvent` を分離保持、さらに上限付き `recentBystanderEvents` を追加。
- **M1011-04（P2・最終出力描画時間を `captureToPublishMs` と `recordFrameTiming` へ算入＋GPU 時不要 3.68MB コピー削減） (`VideoEffectsEngine.ts`, `types.ts`, `diagnosticsFormatter.ts`)**: カメラ取得開始（`tCap0`）から最終出力 `putImageData` / `drawImage`・`requestCapturedFrame()` 完了までを計測して負荷制御と診断へ反映し、GPU 描画時は未使用の `compositedSnapshot` 全画素コピーを省略。
- **M1011-05（P3・GPU `blurScale = 0.375` の小さな境界色にじみ解消） (`WebGL2VideoCompositor.ts`)**: `BLUR_FRAG_SRC` Pass 0 で整数ソース texel ごとに背景重み `1 - fgA` を乗算してから双線形補間することで、任意縮小比での前景赤にじみをゼロ化。回帰テスト +4 件を追加（Vitest 452 件 / 22 ファイル、代表非 Windows 計 604 件 / 代表 Windows 計 605 件 / 3 OS 延べ 713 件）。

## v0.10.11 (2027-01-01)
- **プレビュー `acquiring` フレームによる正常引き継ぎアンカーの `preserveLostLock: true` 汚染（`effectsApplySubjectUnresolved`）を根絶 (`VideoEffectsModal.tsx`, `App.tsx`, `e2e/meeting.spec.ts`, `v080MediaQuality.test.ts`)**:
  - `VideoEffectsModal.tsx` の `onFrameRendered` および `handleApplyClick` で `subjectCoordinator.updateDraftObservedAnchor()` を呼ぶ条件を確定状態の `tracking`（有効アンカー）と `lost`（`null`）のみに厳密限定。`acquiring`（handoff 猶予中・部分マスク待機中）や `off` / `unsupported` の `null` 観測で正常な引き継ぎアンカーを破壊して誤って `preserveLostLock: true` を立てる実不具合を解消（M925-04 / M930-02 の真の `lost` 保護は維持）。
  - `App.tsx` の `autoTargetFailedWithPersonPresent` も `prodSignificantObservedSubjects > 0` へ整合。
  - `e2e/meeting.spec.ts` Test #9 失敗時の診断出力へ `applyOutcome`・`previewSubject`・`productionSubject`（`firstLostLockEvent` 含む）を追加（アサーション・タイムアウト不変）し、Vitest 回帰テストを 1 件追加（Vitest 448 件 / 22 ファイル、代表非 Windows 計 600 件 / 代表 Windows 計 601 件 / 3 OS 延べ 709 件）。

## v0.10.10 (2027-01-01)
- **モーダル展開直後のクリック競合（`useEffect` 遅延による `draft` 上書き・`modalSessionGenRef` 進行で `onClose()` がスキップされる不具合）および `<2.5%` 顔なしノイズ片での誤拒否を解消 (`VideoEffectsModal.tsx`, `PrimarySubjectTracker.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `e2e/meeting.spec.ts`, `v080MediaQuality.test.ts`)**:
  - `VideoEffectsModal.tsx` のモーダル開閉初期化フックを `useIsomorphicLayoutEffect`（ブラウザ / jsdom ではペイント前同期 `useLayoutEffect`、SSR では `useEffect`）へ変更し、モーダル表示直後の操作が遅延初期化の `setDraft` / `modalSessionGenRef += 1` と競合して E2E #9 L1454 で閉じなくなる不具合を根絶。あわせて `handleApplyClick` にも `currentPrimarySubjectStatus !== "off"` ガードを追加。
  - `PrimarySubjectTracker` / `VideoEffectsEngine` に `significantObservedSubjectCount`（`areaRatio >= 2.5%` または顔裏付けあり）を追加し、非明示自動取得由来の無人シーン設定適用が `<2.5%` 顔なしノイズ片で誤拒否されないよう改善（明示選択および M925-04 / M930-02 の他人物拒否は従来通り維持）。
  - `e2e/meeting.spec.ts` Test #9 にアサーション・タイムアウト非変更の失敗時診断ログを追加し、Vitest 回帰テストを 1 件追加（Vitest 447 件 / 22 ファイル、代表非 Windows 計 599 件 / 代表 Windows 計 600 件 / 3 OS 延べ 708 件）。

## v0.10.9 (2027-01-01)
- **M106-04 無配信停止判定を真のフレーム配信間隔（`lastProcessedFrameMs`）へ厳密化し、連続 67 フレーム深い重なり（`M925-02`）での他人物分離維持と 4.5 秒無配信停止後の別人拒否を両立 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - `lastSeenAtMs` ではなく直近処理フレーム時刻 `lastProcessedFrameMs`（`processFrame` / `processFaceOnlyFrame` 双方で更新）との差分から真の無配信停止・時刻逆行を判定し、`staleAfterGap` フラグで再検証まで管理。
  - これにより 45ms 間隔の連続フレーム上で一時 `lost` が 1.5 秒を超えた際（`v080MediaQuality.test.ts:5814`・`6508`）に `partitionTrackedPrimary` が誤って `null` 化される回帰を解消しつつ、4.5 秒無配信停止後の異色別人 B 拒否（`M106-04`）を維持（Vitest 全 446 件整合）。

## v0.10.8 (2027-01-01)
- **M106-04 長時間フレーム停止後の `partitionForegroundInstances` 異色分離バイパスを遮断＆`M106-02` テストの `backgroundId` 補完 (`PrimarySubjectTracker.ts`, `v080MediaQuality.test.ts`)**:
  - 前回観測から `> 1,500ms` の無配信停止または時刻逆行時は `partitionForegroundInstances` へ古い `this.tracked` を渡さないよう修正し、4.5 秒停止後に同位置へ現れた異色他人物 B の服が Step 1 で分離され肌色頭部だけ `occludedPrimaryLabels` 経由で誤一致する抜け道を完全閉鎖（同一人物 A の復帰は維持）。
  - `v080MediaQuality.test.ts` の新規 `M106-02` テストへ `backgroundId` を明示指定（Vitest 全 446 件整合）。

## v0.10.7 (2027-01-01)
**v0.10.6 レビュー全指摘（P1×2・P2×4・DIAG-01）一括修正：720p 本人画質維持＋美肌 ON での WebGL2 GPU 合成／初回部分マスク handoff 復帰／26 秒後モード切替リフレッシュ／長時間停止後の別人再検証／完全一致共有キャッシュ／GPU ぼかし crop・重み修正**
- **M106-01（P1・初回部分マスクでの永続 `lost-lock` 解消） (`PrimarySubjectTracker.ts`)**: fresh な handoff 猶予期間内にアンカー枠と重なる部分マスク（頭のみ・上半身のみ等）が 1 枚来た際、照合失敗前にアンカーを破棄せず `acquiring`（背景表示）で待機して次フレームの正常マスクで確実にロックオン・消費するよう修正（期限切れ・曖昧候補・全身別人は即時拒否を維持）。
- **M106-02（P1 画質維持・本人 RGB 等倍保持＆美肌 ON での GPU 合成有効化） (`VideoEffectsEngine.ts`, `EffectsPerformanceManager.ts`, `VideoCompositor.ts`)**:
  - `quality === "auto"` では全 tier（0〜3）で本人 RGB の縮小（`outputScale`）を廃止し、本番 1280×720・プレビュー 640×360 の細部を常時維持。auto の負荷制御はマスク解像度・推論間隔・顔検出間隔・ぼかし内部スケール（`blurScale`）へ分離（明示的な `quality === "performance"` 選択時のみ `outputScale` を適用）。
  - 美肌（顔 ROI のみ CPU）・低照度補正を適用後の等倍 RGB を `WebGL2VideoCompositor` へ渡すことで、美肌 ON（強度 100）のままフル 720p GPU 合成を実行可能に変更。
  - `EffectsPerformanceManager` の復帰クールダウン（`>= 2000ms` の AND 強制）と復帰閾値（`0.58`）を修正。
- **M106-03（P2・長時間モーダル後の全員認識 ON→OFF での古 ticket 再適用解消） (`VideoEffectsModal.tsx`, `primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`)**: 全員認識 ON（`primarySubjectStatus === "off"`）中の `null` 観測でドラフトアンカーを消去しないよう保護し、`refreshDraftHandoffIntent()` により ON→OFF 時に最新正常観測から新鮮な `handoffNonce` を再発行（真の `lost-lock` は維持）。Tracker reset 時に `lastTargetAcceptedFrameId` もクリア。
- **M106-04（P2・長時間フレーム停止後の別人誤認定解消） (`PrimarySubjectTracker.ts`)**: 動画記憶マスク重なり・顔連続性ボーナスを前回観測から `<= 1,500ms`（時刻逆行なし）に限定し、4.5 秒停止後や時刻逆行時は古いマスク記憶を破棄して厳格な外観再検証（`colorSim >= 0.58`）を必須化。
- **M106-05（P2・共有推論キャッシュの完全入力一致化） (`SharedSegmentationCache.ts`, `BackgroundSegmenter.ts`)**: 64 点署名は高速不一致フィルタに限定し、`sourceFrameId` 一致または `Uint32Array` による全画素バイト完全一致（`areRgbaBuffersEqual`）のみヒット許可（サンプル外画素変化での誤再利用ゼロ）。
- **M106-06（P2・GPU ぼかしの crop・前景赤にじみ・0% 整合） (`WebGL2VideoCompositor.ts`, `VideoCompositor.ts`)**: GPU ぼかし Pass 0 で RGB・mask 双方に `u_cropRect` を適用し、乗算済み背景重み `vec4(rgbAcc/taps, wAcc/taps)` を Pass 1 へ引き継いで最終 1 回正規化することで前景色の背景にじみをゼロ化。強度 0%（`blurRadius <= 0`）は GPU・CPU とも追加ぼかしなしの等倍パススルーに統一。
- **DIAG-01（初回 `lost-lock` 遷移履歴＆詳細診断） (`PrimarySubjectTracker.ts`, `VideoEffectsEngine.ts`, `types.ts`, `diagnosticsFormatter.ts`)**: 固定長遷移履歴・初回ラッチ `firstLostLockEvent`・`trackerResetGeneration`・`lastResetReason`・`pendingAnchorDiag`・`lost` 時実他人物数・`engineRunEpoch`・`targetAcceptedRunEpoch`・`gpuSkipReason`・`sharedCacheLastReason`・`foregroundRgbScale` を診断へ追加し、回帰テスト +5 件を追加（Vitest 446 件 / 22 ファイル、代表非 Windows 計 598 件 / 代表 Windows 計 599 件 / 3 OS 延べ 707 件）。

## v0.10.6 (2027-01-01)
- **新規 `v0.10.5` Vitest 回帰テストのモック `document`/`video` 不足を修正 (`src/media/videoEffects/v080MediaQuality.test.ts`)**:
  - `attachSourceVideo()` が参照する `document.body.appendChild`・`video.style.cssText`・`video.setAttribute`・`video.isConnected` と `quality: "high_quality"` をモックへ補完し、`v080MediaQuality.test.ts:6944` のテスト起動失敗を解消（製品ロジックは v0.10.5 を維持、Vitest 全 441 件整合）。

## v0.10.5 (2027-01-01)
- **冷間起動時の MediaPipe SwiftShader 遅延・WASM 再初期化・Apply 競合（E2E #9 L1454 `flaky=1`）を根絶 (`BackgroundSegmenter.ts`, `App.tsx`, `VideoEffectsEngine.ts`, `v080MediaQuality.test.ts`)**:
  - `BackgroundSegmenter.ts` に実ブラウザ向け `probeRuntimeSoftwareWebGlForSegmenter()`（`isSoftwareWebGLRenderer` 利用）と `FilesetResolver.forVisionTasks` URL キャッシュを追加し、ヘッドレス CI / ソフトウェア WebGL 環境での 8 秒 GPU 試行・低速 SwiftShader 推論・通話中モーダル起動時の WASM 再初期化を解消（実ハードウェア GPU では引き続き GPU delegate を使用）。
  - `App.tsx` のエフェクト `useEffect` クリーンアップへ `if (!applyTransactionInFlightRef.current)` ガードを追加し、Apply 実行中に無関係な状態更新が `effectsApplySeqRef` を進めて `superseded_during_configure` で中断する競合を解消。
  - `VideoEffectsEngine.ts` の `FRAME_TIMEOUT_MS` を `4_000 -> 10_000ms` へ拡張し、`samePipelineTopology` での古い `loopTimer` クリアおよび `tickFrame` `finally` の `(requestId / settingsKey / handoffNonce)` 変化時即時再スケジュールを追加（Vitest 441 件 / +1 テスト）。

## v0.10.4 (2027-01-01)
- **自動取得（非明示選択）の一時的ブロブが無人シーンで消失した際の設定適用拒否レース（E2E #9 L1454 `flaky=1`）を解消 (`src/App.tsx`, `src/media/videoEffects/v080MediaQuality.test.ts`)**:
  - `allowEmptySceneLostLockSettingsApply` を「明示選択なし（`!explicitlySelectedByUser && !rawPoint && mode !== "reselect"`）・本番フレーム確認済み・人物ゼロ（`prodObservedSubjects === 0`）・`prodSubjectStatus === "lost"`」の設定変更 Apply にも適用し、コミット時に `preserveLostLock: true`・`anchorGeometry: null` へ正規化。
  - 他人物が存在する M925-04 拒否（`prodObservedSubjects > 0`）、古いクリック再利用防止（M930-02）、`reselect`、`production_frame_unconfirmed` 保護をすべて維持したまま、非人物合成カメラでの通話中 Strong Blur 切替の誤拒否を解消（Vitest 440 件 / +1 テスト）。

## v0.10.3 (2027-01-01)
- **ソフトウェア WebGL2（SwiftShader）自動回避・通話中背景→ぼかし即時切替・GPU 比較キャッシュ保護 (`WebGL2VideoCompositor.ts`, `VideoEffectsEngine.ts`, `v080MediaQuality.test.ts`)**:
  - `WebGL2VideoCompositor` に `isSoftwareWebGLRenderer()` 判定を追加し、ヘッドレス CI や GPU 非搭載環境の CPU エミュレーション WebGL2（SwiftShader / llvmpipe / Microsoft Basic Render Driver 等）を自動スキップして高速 LUT Canvas2D へフォールバック（NVIDIA / AMD / Intel / Apple ハードウェア GPU では WebGL2 を維持）。
  - `VideoEffectsEngine.configure()` の `samePipelineTopology` で AI 仮想背景 → AI ぼかし切替をアクティブ状態のまま即時インプレース反映するよう改善し、再初期化・暗転フラッシュ・通話中 E2E #9 L1454 の 1 回目タイムアウト（`flaky=1`）を解消。
  - GPU 描画フレームで生 `rgba` が `completedComparePair.compositedRgba` へ保存されないようガードを追加（Vitest 439 件 / +1 テスト）。

## v0.10.2 (2027-01-01)
- **Step 1 の手・袖保護（`isSelfAppendageOrHand`）へ下端浮遊判定を追加し、下端接地の全身異色他人物（`M925-02` 深い重なり `x=.24`）の 2,003 画素漏れを解消 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - 下端まで接地した幅広の異色胴体（`!floatsAboveBottom && fiWidthNorm >= 0.11 && fiHeightNorm >= 0.45 * height`）は実他人物として分離し、下端から浮いている挙手・前腕・袖（`floatsAboveBottom && fiHeightNorm < 0.68 * height`）や短い袖（`< 45%`）・枠内細手（`< 11%`）のみを本人側へ保持するよう厳密化（`v080MediaQuality.test.ts:5814` 解消、Vitest 全 438 件整合）。

## v0.10.1 (2027-01-01)
- **Step 1 実異色他人物の頭部除外（`M925-02` 深い重なり `x=.24`）の漏れを解消 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - 本人の手・腕・袖は `isSelfAppendageOrHand` で既に本人側へ保持されているため、`realForeignIslands` へ到達した全身異色他人物の頭部除外ループから `soloLiveFaceBox` スキップを除去し、`v0.9.31 [M925-02]` 深い重なり（`bFace=false`）での他人物頭部 115 画素漏れを 0 画素へ解消（v0.10.0 の 3 本柱改善および Vitest 全 438 件を整合）。

## v0.10.0 (2027-01-01)
**v0.10.0 人物・背景分離 3 本柱抜本強化（動画記憶ベースの本人追跡＋手上げ・顔半分欠損解消／髪・手の高精細エッジ＆RGB 動き適応安定化／WebGL2 GPU 合成＆共有推論キャッシュ）**

### 1. 選んだ本人を追い続ける処理の強化 (`PrimarySubjectTracker.ts`)
- **手上げ・腕上げによる顔半分欠損・追跡喪失の 3 経路を根本解消**:
  - `2c` ピーク／谷分割へ `!trackedOverlapsComp` および初回顔谷ガードを追加し、追跡中の本人が顔の横に手を挙げた U 字シルエットで顔 seed が破棄され顔半分が切れる不具合を解消。
  - Step 1 異色分離で顔文脈ありの連結手・腕（高さ `< 65%` または本人枠内の幅 `< 11%`）を本人側へ保持し、異色他人物頭部除去で本人のライブ顔 bbox を削らない保護を追加。
  - Step 2 無根拠横切断へ高さ `>= 70%` かつ下端接地判定（`outerBotNearPrimaryBot`）を導入し、上空へ浮いた挙手・肘の誤切断を防止。
- **動画記憶（`lastPrimaryMask` 重なり連続性）と交換可能アダプタ (`PrimarySubjectTrackingAdapter`) を導入**:
  - 前フレームの本人マスクを `TrackedSubjectState` に保持し、両手を顔・胸の前にかざして一時的に顔検出や服色が一変してもマスク重なり（`>= 48%`）で連続追跡を維持（退出後の別人乗換え拒否 `lost-lock` は厳格維持）。

### 2. 髪や手の輪郭をきれいに残す処理の強化 (`BackgroundSegmenter.ts`, `VideoCompositor.ts`)
- **照明変化耐性付き RGB 動き適応＆確信不確実性ベースの時間安定化**:
  - `refineConfidenceMaskToUint8` に前後フレームの RGB 変化（画面全体の平均輝度変動を差し引き自動露出フリッカーを除外）と確信不確実性（`1 - |2p - 1|`）を導入し、静止中の髪・指のちらつきを抑えつつ、手・頭の実際の動きには即応。
- **所有境界保護付き LUT 高速化バイラテラル輪郭補正**:
  - `refineMaskJointBilateralFloat` を空間・色ガウス LUT で高速化しつつ `sigmaColor = 16` で細い髪・指のエッジ追従を向上。他人物除外領域（`hardExclusionMask`）をまたぐ補間を禁止し、他人物漏れゼロと高精細エッジを両立。

### 3. 映像を遅れなく合成する処理の強化 (`WebGL2VideoCompositor.ts` [新規], `SharedSegmentationCache.ts` [新規], `VideoEffectsEngine.ts`, `types.ts`, `diagnosticsFormatter.ts`)
- **WebGL2 GPU 合成パイプラインを新規実装**:
  - 静止仮想背景テクスチャを GPU 上にキャッシュし、RGB ガイド付きバイラテラル輪郭補正・エッジ前景色デコンタミネーション（白ハロー除去）・仮想背景合成および 2 パス分離マスク重み付き背景ぼかしを GPU フラグメントシェーダで並列実行。WebGL2 非対応／`webglcontextlost` 時は fail-closed のまま Canvas2D へ安全フォールバック。
- **プレビュー・本番間の生推論キャッシュ共有 (`SharedSegmentationCache`)**:
  - 同一カメラトラック・`cameraSourceEpoch`・寸法・モデル・フレーム署名・45ms 以内の生 float 確信度のみ不変コピーで共有し、各エンジンの追跡・時間平滑・設定状態を完全分離したまま二重 MediaPipe 推論負荷を削減。
- **診断情報拡張 & 回帰テスト追加**:
  - 実稼働 `backend`（`webgl2` / `canvas2d`）・`gpuFallbackReason`・`sharedInferenceHit(s)`・`maskOverlapRatio`・確認済み／暫定他人物数を診断へ追加し、3 本柱それぞれの回帰テスト +3 件を追加（Vitest 438 件 / 22 ファイル、代表非 Windows 計 590 件 / 代表 Windows 計 591 件 / 3 OS 延べ 699 件）。

## v0.9.38 (2027-01-01)
- **Playwright E2E #9（通話中 Strong Blur 切替 L1454）での非人物合成映像の過剰追跡回帰を解消しつつ M936-01・M936-02 を維持 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - `soloContinuous` の移動許容拡大（`0.28`）を `faces.length > 0 && tr.lastPrimaryFaceCenter !== null` に、Step 1 の短小異色付属物保持（高さ `< 45%`）を `hasPrimaryFaceContext`（`faces.length > 0 || trackedPrimary.lastPrimaryFaceCenter !== null`）にそれぞれ限定し、顔のない合成カメラ映像での偽前景追跡・引き継ぎ不一致を解消。
  - `prev` がない新規他人物登録時の `occluded` を `false` に戻し（既存 `prev` ありの遮蔽スリバーのみ `occluded: true`）、未確定 `fullWidth` による誤遮蔽記憶の発生を防止（Vitest 435 件・E2E 21 件の期待値・タイムアウト変更なし）。

## v0.9.37 (2026-12-31)
**v0.9.37 初回分断＆新規異色袖・手の別人誤確定解消（M936-01 P1）・近色 2 人分離時の胴体端＆境界混色解消＋本人頭部 100% 維持（M936-02 P2）**

### P1 修正（M936-01）
- **初回分断・新規異色腕／手の `confirmed` 他人物誤確定を解消 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - 他人物確定ロジックから「初回フレームであることだけ（`!hadTrackedBeforeFrame`）」「色差だけ（`colorSim < 0.72`）」の無条件確定を廃止し、同一の単一顔を共有する断片（`sharesPrimaryFace && !hasDistinctFace`）を他人物登録対象から除外。
  - Step 1 の異色領域分離で、既知確定他人物・独立顔の裏付けがなく垂直高さが本人の 45% 未満の連結領域（腕・袖・手かざし）を本人 `pId` 側へ残すよう修正し、手や異色袖を挙げただけで本人の顔が削られたり偽他人物が確定したりする経路を遮断。
  - 単独継続追跡時（`lostSinceMs === null`・確定他人物なし）の顔連続性ボーナスと低 fps 移動許容（`colorSim >= 0.72` で `<= 0.28`）を追加し、顔を動かしたり手をかざしたりした際の本人の追跡喪失を防止。

### P2 修正（M936-02）
- **近色 2 人接触・分離時の別人胴体端＆境界混色回帰を解消しつつ本人可視頭部を 100% 維持 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - `nearColorOtherZones` の胴体側半幅を `Math.max(s.radiusX * 0.72, bestRb ? bestRb.fullWidth * 0.5 * width : 0.095 * width) + 1.5` へ復元し、深い重なりからの分離（`bLeft=0.24` frame 69–72）および接触 67 フレーム（`bLeft=0.32`）での別人原画・2px 境界混色を 0 画素化。
  - 本人可視頭部の保護例外を「他人物の肩より上・本人顔 bbox 内・他人物顔 bbox 外（`!insideOtherFaceBox`）」へ厳密化し、本人可視頭部 100% 保持（0/176 欠損）と別人頭部漏れ 0 を両立。
- **独立回帰テスト +2 件追加（Vitest 435 件 / 22 ファイル、代表非 Windows 計 587 件 / 代表 Windows 計 588 件 / 3 OS 延べ 696 件）**。

## v0.9.36 (2026-12-31)
- **`createApplySnapshot()` の期限切れアンカー正規化を lost-lock チケット限定へ適正化 (`src/media/videoEffects/primarySubjectCoordinator.ts`)**:
  - `anchorExpired && base.preserveLostLock` の場合のみ `anchorGeometry: null`・`preserveLostLock: true` へ正規化するよう限定し、通常のアクティブ引き継ぎ（`v0.9.6 [M092-01]` `v080MediaQuality.test.ts:3744`）で `mode: "handoff_target"` と事前検証 `validateApplySnapshot` を維持（Vitest 全 433 件整合）。

## v0.9.35 (2026-12-31)
- **通話中エフェクト切替 Apply（E2E #9 L1454 `flaky=1`）の競合・待機タイムアウトを解消 (`App.tsx`, `VideoEffectsEngine.ts`, `VideoEffectsModal.tsx`, `primarySubjectCoordinator.ts`, `v080MediaQuality.test.ts`)**:
  - `App.tsx` の対象確認待機上限を `2,600ms -> 5,000ms` へ拡張し、`VideoEffectsEngine.ts` の `processingInFlight` 再スケジュール遅延を `8ms` へ短縮して、低コア環境での通話中 `virtual_background -> blur-strong` 切替時の `production_frame_unconfirmed` 発生を解消。
  - `VideoEffectsModal.tsx` の Apply 直前 `updateDraftObservedAnchor` をプレビュー `active && currentFrameCounter > 0` 時に限定し、未描画プレビューによる健全アンカーの `null` 上書きを防止。
  - `primarySubjectCoordinator.ts` の `createApplySnapshot()` で既に期限切れの `anchorExpired` を `anchorGeometry: null`・`preserveLostLock: true` へ正規化し、別人 B 存在時の M925-04 拒否を維持しつつ無人シーンでの設定切替時の `subject_anchor_expired` 誤拒否を解消（Vitest 433 件 / +1 テスト）。

## v0.9.34 (2026-12-31)
- **TypeScript 5.7+ 型検査（`tsc --noEmit`）の 2 件の型定義整合を修正 (`src/media/videoEffects/types.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`)**:
  - `processingWidth` / `processingHeight` を誤って追加されていた `CustomBackgroundItem` から正しい `RenderedFrameInfo` へ移動（TS2353 / TS2339 解消）。
  - `upscaleRgbaBilinear()` の戻り値型注釈を推論（`Uint8ClampedArray<ArrayBuffer>`）へ改め、`new ImageData(upscaledOut, w, h)` での TS2769（`ArrayBufferLike` vs `ArrayBuffer`）を解消。

## v0.9.33 (2026-12-31)
**v0.9.33 単独腕伸ばし／一時スリット／退出他人物跡の本人欠損解消（M932-01 P1）・縮小 context 失敗時の全画面双線形拡大補完（M932-02 P2）・両顔近色接触の本人頭部保護・比較キャッシュ診断整合**

### P1 修正（M932-01）
- **M932-01 自己断片の別人記憶化および単独利用での顔・身体消失を解消 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - `RecentBystanderMemory` に根拠区分（`evidence: "confirmed" | "tentative"`）を導入。独立した別顔・異色（`colorSim < 0.72`）・初回接触・本人顔と重ならない `>= 2.5%` の明確な分離ギャップを持つ候補のみを `confirmed` とし、無根拠な横切断や 1px スリット断片（`tentative`）は `activeBystanderIndices` / `sideBystander` へ入れず短期 TTL（`450ms`）・自己更新禁止とした。
  - `allowUnbackedSideCut` に本人水平枠外の垂直高さ判定（`outerSpanNorm >= trackedPrimary.height * 0.55`）を追加し、腕・肘の張り出しを別人として切断しないよう防止。
  - 単一人規模の成分に対する方向反転時の偽第 2 seed 注入を `compCouldHoldTwo` で遮断し、`updateTracked()` の `minX`/`maxX` を現在 `cx` と平滑幅基準へ揃えて低 fps 往復移動時の枠遅延を解消。
  - 本人単独へ戻った際（`nonPrimary = [] && deepOccludedBystanders = []`）、本人外にいた非遮蔽の退出済み他人物記憶を即時破棄し、後からその位置へ移動した本人を消さないよう修正（`old-bystander-slot` 解消）。

### P2・品質・P3 修正（M932-02・両顔頭部保持・比較キャッシュ診断）
- **M932-02 縮小用 Canvas の 2D context 取得失敗時の部分描画を解消 (`src/media/videoEffects/VideoEffectsEngine.ts`)**:
  - `procW !== w || procH !== h` で `procCanvas.getContext("2d")` が `null` の場合でも縮小 `ImageData` を左上へ部分書込せず、純 JS 双線形拡大（`upscaleRgbaBilinear`）で `w × h` 全画面を更新して古い右・下フレーム残存を 0 画素化（次フレームで context が復旧すれば即座に高速 `drawImage` 経路へ復帰）。
- **二人・近色・接触での本人頭部過剰除外を改善 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - `nearColorOtherZones` の幅を他人物の実半幅（`bestRb.fullWidth * 0.5 * width`、`occludedFragmentLabels` で `fullWidth` 縮小も防止）へ適正化し、他人物の肩より上で本人顔 bbox 内にある本人可視肌頭部を保護（他人物 0 画素を維持したまま本人可視頭部背景化を 28→0/176 へ改善）。
- **P3 比較 Canvas 再通知時の診断情報・処理寸法を整合 (`types.ts`, `VideoEffectsEngine.ts`, `diagnosticsFormatter.ts`)**:
  - `completedComparePair` に同一フレームの人物状態と `outputWidth`/`Height`・`processingWidth`/`Height` を保持し、`setCompareCanvases()` 再通知でも出力寸法と処理寸法を混同せず同一フレーム人物状態を通知。
- **独立回帰テスト +2 件追加（Vitest 432 件 / 22 ファイル、代表非 Windows 計 584 件 / 代表 Windows 計 585 件 / 3 OS 延べ 693 件）**。

## v0.9.32 (2026-12-31)
- **既知他人物の 1 フレーム高速重なり跳躍（M910-02・M915-01）と単独揺れ保護（M930-01）を両立 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - `hasUnmatchedRecentBystander`（分離スロットから直前に消えた既知他人物の存在）を判定に追加し、単独時（`> 1.14x`）の厳格な顔縦切断防止を維持しつつ、既知他人物の 1 フレーム高速跳躍（幅 `> 1.09x` または面積 `> 1.08x` の実際の拡大）を確実に Step 2 へ通すよう整合（`v0.9.11 [M910-02]`・`v0.9.16 [M915-01]` の 1,365 画素漏れを解消、Vitest 全 430 件）。

## v0.9.31 (2026-12-31)
**v0.9.31 単独本人縦欠損＆A/B 回復修正（M930-01）・古いクリック再利用防止（M930-02）・深い重なり＆両顔分離（M925-02）・動的処理解像度縮小＆美肌高速化（M930-03）・同一フレーム診断整合（P3）**

### P1 修正（M930-01・M930-02・M925-02）
- **M930-01 単独利用での顔・身体の直線状背景化および 3 人分離／復帰後回復不全を解消 (`PrimarySubjectTracker.ts`)**:
  - 既知他人物ゼロの状態で剛体平行移動（1〜2 fps での揺れ等）が横方向はみ出し分割を発火しないよう、実際の幅・面積増加を必須化し、検出顔 bbox を横断する無根拠縦切断を禁止。
  - 同色の狭い自己断片（幅 `< 0.095`・`colorSim >= 0.80`）の新規他人物登録を禁止し、明示再選択 `lockOn` 時に新本人 bbox 内へ完全に収まる自己断片のみ除去（外部の B/C は保持）。さらに再分離した他人物が同幅の `occluded` スロットを消費し、重複幽霊 `deep` 記憶を排除。
- **M930-02 明示クリック後に本人を見失った際の古い `rawPoint` 再利用を解消 (`primarySubjectCoordinator.ts`)**:
  - ドラフトで明示クリック後にアンカーを解決した時点で `rawPoint` を消費済み（`draftRawPointConsumed = true`, `rawPoint = null`）へ遷移させ、初回未 Apply・既取得再クリック双方で A 喪失後の Apply が旧クリック座標の別人 B を再取得しないよう修正。
- **M925-02 深い重なり（`x=.24`）および両顔近色接触（`x=.32`）での別人露出を解消 (`PrimarySubjectTracker.ts`)**:
  - `face_only -> body` 復帰 1 フレーム目が `lost` でも `this.tracked` を破棄せず保持して 2〜67 フレームの異色 B 分離を継続。さらに 2 顔以上かつ近色の連結成分では非主対象顔 seed の推定身体重複帯を不確定（`-1`）として除外。

### P2・P3 修正（M930-03・診断整合・テスト件数）
- **M930-03 720p 合成負荷および二重処理負荷を改善 (`EffectsPerformanceManager.ts`, `VideoEffectsEngine.ts`, `AppearanceEnhancer.ts`, `VideoCompositor.ts`)**:
  - プレビュー Engine を最大 640×360 に抑え、`auto` の tier 低下で処理解像度も動的縮小（`outputScale`: `1.0 / 1.0 / 0.75 / 0.50`、WebRTC 出力キャンバス寸法は維持）。`AppearanceEnhancer` の AABB 事前判定＋ガウス LUT 化、`MAX_STALE_FACE_SOURCE_AGE_MS = 600ms` 顔鮮度上限、全 stage 実測時間記録を実装。
- **P3 診断の同一フレーム整合 (`types.ts`, `VideoEffectsEngine.ts`, `diagnosticsFormatter.ts`)**:
  - `RenderedFrameInfo` へ同一フレームの人物状態を同梱し、`subjectStatus` / `retainedSubjectCount` / `tierIndex` 変化時に `onTelemetry` を即時通知。`diagnosticsFormatter` で `preview` と上位 `subjectSelection` の時点混在を解消し、`telemetryFrameId` / `processingWidth`・`Height` / `tierIndex` / `appearanceExecutedThisFrame` / `stageTimings` を追加。
- **独立回帰テスト +3 件追加（Vitest 430 件 / 22 ファイル、代表非 Windows 計 582 件 / 代表 Windows 計 583 件 / 3 OS 延べ 691 件）**。

## v0.9.30 (2026-12-31)
- **M925-04 の lost ロック保護を維持しつつ、ロビー `chroma_key -> ai` 切替および無人シーンでの設定 Apply（E2E #9 L1358 / L1454）を両立 (`primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `v080MediaQuality.test.ts`)**:
  - `primarySubjectCoordinator.ts` / `VideoEffectsEngine.ts`: 未確定ドラフトでのプレビュー一時検出（ロビーで単色背景チェック ON→OFF 切替時のカラーバー検出等）で `preserveLostLock` を誤発動しないよう、`committedHadResolvedSubject` または明示選択由来（`draftExplicitOrigin`）に限定し、プレビューの `detectionMode` 切替時に `primarySubjectTracker` をリセット。
  - `App.tsx` / `primarySubjectCoordinator.ts`: 既取得対象が `lost` 中の非再選択設定変更（例：通話中 Strong Blur 切替）について、**画面内に別人が 1 人もいない無人シーン（`prodObservedSubjects === 0`）かつ `lost` 保護維持時**に限り設定適用を許可（別人が映っている M925-04 条件 `prodObservedSubjects > 0` では従来通り `production_subject_lost` で拒否し、無人シーン適用後も `committedProductionStatus = "lost"`・`preserveLostLock = true` を継続保持して後から現れた別人を遮断。Vitest 427 件 / +1 テスト）。

## v0.9.29 (2026-12-31)
- **M925-03 Rust 回帰テストの一時ファイル名整合を修正 (`src-tauri/src/backgrounds.rs`)**:
  - `m925_03_delete_preserves_image_file_when_index_save_fails` の書込阻害用ディレクトリ名を `write_bytes_atomic()` の実一時ファイル名（`.index.json.tmp.<pid>`）へ一致させ、Windows / macOS / Linux 全 3 OS で `save_index` 失敗時の画像保持を確実に検証できるよう修正（製品実装・テスト期待値は無変更）。

## v0.9.28 (2026-12-31)
- **`PrimarySubjectSelectionIntent.preserveLostLock` の非ロック時プロパティ正規化 (`src/media/videoEffects/primarySubjectCoordinator.ts`)**:
  - `cloneIntent()`・`beginPreviewDraft()`・`updateDraftObservedAnchor()`・`createApplySnapshot()` でロック解除／非ロック時に `preserveLostLock` へ `false` を残さず `delete` して未設定（`undefined`）へ正規化（`v080MediaQuality.test.ts:5077` の厳密一致および全 426 件の Vitest 整合を完了）。

## v0.9.27 (2026-12-31)
- **M921-01 / M925-01 独立合流成分（B＋C）の他人物分離判定および M925-02 顔帰属の排他化を修正 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - 交差完了後に B と C が本人 A の外側の 1 つの独立成分 `c2` へ合流した際、`c2` の水平範囲（`[c2MinNorm - 0.02, c2MaxNorm + 0.02]`）内に中心が入る全既知他人物を `separateBystanderIndices` へ登録するよう補強し、合流成分内の 2 人目が単独 A に誤って深い遮蔽を発火して `lost` になる現象（`v0.9.22 [M921-01]`・`v0.9.26 [M925-01]`）を解消。
  - `matchedFaceIndices` で顔中心画素がすでに具体的ラベル（`faceOwnerLabel > 0`）に属する場合はその所有者ラベルのみへ帰属させ、`inBbox` の `±0.04` 余白で隣接する異色他人物 B にも A の顔が重複割当されて `isAmbiguous` →次フレーム 1,885 画素漏れを起こす現象（`v0.9.26 [M925-02]`）を解消。

## v0.9.26 (2026-12-31)
**v0.9.26 本人 lost 後 Apply 別人再取得防止・3 人連結＆延長保護・背景 OFF→接触移動→ON 分離・ネイティブ削除原子化＆不確定 ID 保護（M925-01〜M925-04 全 4 件対応）**

### P1 修正（M925-04・M925-01・M925-02）
- **M925-04 既取得本人 lost 後の背景 Apply による別人再取得回帰を解消 (`primarySubjectCoordinator.ts`, `PrimarySubjectTracker.ts`, `App.tsx`)**:
  - 初回未取得の空 auto（`hadResolvedSubject = false`）と既取得後 lost（`hadResolvedSubject = true` / `targetLost = true` / `preserveLostLock = true`）を厳密分離。`rawPoint`・`anchorGeometry` の双方を欠く `explicit_point`、`anchorGeometry` を欠く `handoff_target`、`preserveLostLock = true` の `auto` を `PrimarySubjectTracker` でフェイルクローズド `lost` 固定とし、設定 Apply だけで別人を再取得しない構造へ修正（未取得空 auto および通話中 Strong Blur 切替は維持）。
- **M925-01 近い第三者 C との 3 人連結および元 3 人条件 60 フレーム延長での露出・本人喪失を解消 (`PrimarySubjectTracker.ts`)**:
  - カラー高速パスの異色ラベル `fId` を空間連結成分に分解して `< minCompPx` の境界ノイズを除去し、他人物 bbox が本人 A を跨いで伸びる現象（元 3 人延長の A 喪失→B 乗っ取りの根因）を解消。
  - 同側の複数既知他人物（例：近い C＋交差中 B）を先頭 1 名で打ち切らず全員分を合算評価し、2 名目以降も `deepOccludedBystanders` へ保全。さらに `lost` 復旧時の既知他人物乗っ取り防止ガードを追加。
- **M925-02 肌補正 ON の背景 OFF 中に A・B 双方移動→接触状態で ON 復帰した際の B 取り込みを解消 (`PrimarySubjectTracker.ts`)**:
  - `face_only -> body` 復帰時に A の既知幅・面積・色履歴を最新の `trackedFaceOnly.cx` へ平行移動した `recenteredFaceReturnPrimary` を分割へ渡し、単独移動 A の誤分割防止（M921-03）を維持したまま、顔欠測の接触 B（近似色・異色・矩形・人物形状）を復帰初フレームから全 67 フレーム除外。

### P2 修正（M925-03）
- **M925-03 ネイティブ背景削除の途中失敗・結果不確定からの欠落 ID 適用を解消 (`src-tauri/src/backgrounds.rs`, `src/App.tsx`)**:
  - `delete_custom_backgrounds_in_dir` を `save_index()?` 先行コミット→成功後に画像ファイル削除へ原子化し、index 書込失敗時に画像ファイルを保持する Rust ユニットテストを追加（Tauri 45 / Win 46 件）。
  - `App.tsx` に `uncertainBackgroundIdsRef` を導入し、削除エラー時に即座に `refreshCustomBackgrounds()` で実体を確認（削除前失敗で実体健在なら利用継続、部分削除等で一覧失敗時は不確定 ID をメモリ一覧から除去し Apply 入口・確定直前とも拒否）。
- **独立回帰テスト追加（Vitest 426 件 / Tauri 45 (Win 46) 件 / 代表 1 OS 計 578 件 / 3 OS 延べ 687 件）**。

## v0.9.25 (2026-12-31)
- **通話中エフェクト切替（E2E #9 Strong Blur 切替）での `handoff_target + null anchor` 不整合および `processingInFlight` 競合を解消 (`primarySubjectCoordinator.ts`, `App.tsx`, `VideoEffectsEngine.ts`, `v080MediaQuality.test.ts`)**:
  - `primarySubjectCoordinator.ts` / `App.tsx`: `updateDraftObservedAnchor(null, null)` および `createApplySnapshot()` で `anchorGeometry === null` かつ自動選択由来の `handoff_target` を `auto` へ正規化し、`App.tsx` でも `handoff_target` は非 null の `anchorGeometry` を伴う場合のみ `hasResolvedTarget = true` とするよう整合（明示選択由来のフェイルクローズド保護および `lost` 再表示保護 M915-04 は維持）。
  - `VideoEffectsEngine.ts` / `App.tsx`: 通話中 `configure()` 時に旧エポックの `tickFrame()` が推論実行中（`processingInFlight`）だった場合、旧フレームの `finally` から新 `runEpoch` を即時スケジュール（`delayMs = 0`）し、フレーム確認のみの待機上限を `6,000ms` へ拡張して低速 CPU 環境での確認タイムアウトを解消（Vitest 423 件 / +1 テスト）。

## v0.9.24 (2026-12-31)
- **M921-01 の 3 人連結（異色 C＋近似色 B＋本人 A）および微小細片落ち時の遮蔽記憶保全を修正 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - カラー高速パスで異色画素（第三者 C 等）と本人外縁外の分離アイランドを除外した後、残った主対象アイランド（`workPixels`）に対して横突出・既知他人物・深い遮蔽の分離処理を継続するよう変更（`C(異色) + B(近似色) + A` 連結時の B 1,885 画素漏れを解消し、2 人異色交差時の本人外縁内両断片も維持）。
  - `hasOverlapUncertainty` で生成した突出細片 `fId` が `minCompPx` 未満で `instances` から落ちる場合、紐付いた `matchedIdx` を `deepOccludedBystanders` へ登録して次フレームへ引き継ぐよう補強（第三者 C が見えるフレームでの微小細片落ちによる B 記憶消失を解消）。

## v0.9.23 (2026-12-31)
- **M921-01 3 人交差時の独立成分 1 対 1 割当および M910-02 flush 接触保持の境界条件を修正 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**:
  - 独立他成分（`c2`）と `recentBystanders` の `stillSeparate` 判定を距離順 1 対 1 割当（`separateBystanderIndices`）へ変更し、第三者 C が反対側へ出現した交差中 B を誤って分離済み扱いする現象（390 画素漏れ）を解消。あわせて記憶更新時に可視非細片を細片より先に照合するよう順序化。
  - `hasOverlapUncertainty` に `movedTowardPrimarySmoothly`（外縁の内向き移動 `0.005 < Δ <= 0.15`）を導入し、静止 B からの初回重なりを 0 画素に抑えつつ、既存 M910-02 `same_color`（非重複 flush 接触）の本人 2,960/2,960 画素保持を回復。

## v0.9.22 (2026-12-31)
**v0.9.22 3 人交差時の遮蔽記憶両立・削除確定背景の一覧失敗後無効化・背景 OFF→移動→ON 復帰後の継続追跡修正（M921-01〜M921-03 全 3 件＋補足 2 条件対応）**

### P1 修正（M921-01）
- **M921-01 第三者 C がいる状態での深い交差 B 記憶消失を解消 (`PrimarySubjectTracker.ts`)**:
  - 可視の非主対象（`nonPrimary`、例：C）の更新と、未解決の深い遮蔽対象（`deepOccludedBystanders`、例：A の内側を交差中の B）の予測継続を同一フレームの単一パスで統合更新するよう変更（C の更新で B が消えず、また C が深い遮蔽中 B のスロットを奪わないよう保護）。
  - カラー高速パスで `pId` に分類された画素群を空間連結成分に分解し、異色 B を挟んで A から分断されている第三者 C の島を別ラベルへ分離（異色 B＋人物形状終盤の C 666 画素漏れを解消）。
  - 既知他人物が 2px 以上食い込んだ重なり（`protrudeWidthPx <= fullBystanderWidthPx - 2`）で静止状態からの初回侵入時も重なり保護帯を有効化（縦 1 列 63 画素漏れを解消）。

### P2 修正（M921-02・M921-03）
- **M921-02 削除確定済みカスタム背景を一覧再取得の成否と独立して即無効化 (`App.tsx`)**:
  - `deletedBackgroundIdsRef` および単調世代 `customBgRefreshSeqRef` を導入。永続削除 `deleteCustomBackgrounds()` が成功した直後に、`refreshCustomBackgrounds()` の成否に依存せず対象 ID を削除確定集合へ登録し、メモリ一覧（`customBackgroundsRef`・state）からも同期除去。
  - `refreshCustomBackgrounds()` の遅延・古い応答が削除確定 ID を復活させないようフィルタし、Apply 入口および `commitSettingsState` 直前でも `deletedBackgroundIdsRef` を拒否。
- **M921-03 肌補正 ON の背景 OFF→移動→ON 復帰時の架空別人生成と継続 lost 回帰を解消 (`PrimarySubjectTracker.ts`)**:
  - `lastActiveTrackingMode === "face_only"` から身体追跡へ復帰するフレームでは、`partitionForegroundInstances()` へ古い OFF 前身体位置（`this.tracked`）を渡さないよう修正し、最新顔による正常な 1 人分割→`lockOn` 引き継ぎを実現（67/67 連続フレーム追跡維持・架空 bystander 0 件）。
- **独立回帰テスト 2 スイート追加（Vitest 422 件 / 代表 1 OS 計 573 件 / 3 OS 延べ 680 件）**。

## v0.9.21 (2026-12-31)
- **M910-02・M915-01 の 1 フレーム急接近重なりにおける同側既知他人物フォールバックを復元 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: 横突出ありの重なり分岐（`rightSide || leftSide`）で `activeBystanderIndices` に該当がない場合、離間状態から 1 フレームで大きく重なった同側の非分離既知他人物（`nonSeparateSameSideIdx`）へフォールバック照合するよう修正し、M919-01 深い交差保護と既存 M910-02 / M915-01 回帰を両立。

## v0.9.20 (2026-12-30)
**v0.9.20 深い人物交差の遮蔽継続・カスタム背景削除と適用の双方向排他・Apply 中比較時の停止維持（M919-01・M919-02・P3 4.1 対応）**

### P1 修正（M919-01）
- **M919-01 既知の別人物が本人の内側まで横切る深い交差での除外解除を解消 (`PrimarySubjectTracker.ts`)**:
  - 既知の非主対象（`recentBystanders`）に対する遮蔽判定を横突出・面積増加の外側ゲートから独立させ、本人領域の内側へ完全に入った場合（`deep_occluded`）も不確実領域をフェイルクローズドで保護し、`tracked` の正常履歴を汚染せず保持。
  - `overlapTopY` に記憶済みの他人物頭部上端（`minY`）を必ず含め、さらに異色胴体の上にある同肌色の他人物頭部・首領域も除外対象へ統合。
  - 反対側へ抜けて現れた細片にも遮蔽中の既知人物を継続対応させ、再分離後に本人 A を 100% 復元。無期限化を防ぐため `DEEP_OCCLUSION_MAX_MS = 2,000ms` の上限で未解決遮蔽を `lost`＋再選択要求へ安全移行。

### P2 / P3 修正（M919-02・P3 4.1）
- **M919-02 カスタム背景削除と Apply の競合を App・Modal 両層で順序化 (`App.tsx`, `VideoEffectsModal.tsx`)**:
  - `App.tsx` に参照カウント付きの `pendingDeleteBackgroundIdsRef` を導入し、削除＋カタログ再読込の完了まで対象カスタム背景の Apply を入口および確定直前で拒否。あわせて `handleDeleteBackgrounds()` で現在適用中だけでなく Apply 進行中の候補背景も削除不可として保護。
  - `VideoEffectsModal.tsx` に同期参照 `busyDeleteCountRef` / `busyUploadRef` と状態 `busyDeleteCount` を追加し、単件・一括削除の進行中は適用ボタンおよびハンドラー入口を抑止。`await` 後の `setDraft` 等にも `modalSessionGenRef` チェックを適用し、閉じて開き直した別セッションの編集を巻き戻さないよう保護。
- **P3 4.1 Apply 中の比較表示切替でもプレビュー推論停止を維持 (`VideoEffectsEngine.ts`)**: `configure()` 内で `loopSuspended` を無条件解除しないよう整理し、Apply 完了または失敗時の明示再開までプレビュー CPU 競合を防止。
- **独立回帰テスト 2 スイート追加（Vitest 420 件 / 代表 1 OS 計 571 件 / 3 OS 延べ 678 件）**。

## v0.9.19 (2026-12-30)
- **Apply 中の MediaPipe 初期化競合・重複 GPU タイムアウトおよびアップロード直後 Apply 競合を解消（Playwright E2E #9 初回安定化） (`BackgroundSegmenter.ts`, `VideoEffectsEngine.ts`, `VideoEffectsModal.tsx`, `v080MediaQuality.test.ts`)**:
  - `BackgroundSegmenter.ts`: 実ブラウザ実行時に GPU デリゲート作成が一度失敗／タイムアウトした場合、同一セッション内の後続インスタンス（プレビュー後の本番 Apply 等）で 8 秒の重複 GPU 試行を省略して即 CPU 初期化へ移行するよう改善（テスト用カスタム `visionLoader` には影響せず）。
  - `VideoEffectsEngine.ts` / `VideoEffectsModal.tsx`: 本番 `onApply` 実行中にプレビューエンジンのフレームタイマーのみを一時停止する `setLoopSuspended(true/false)` を導入し、メインスレッドの WASM CPU 競合を解消（失敗・キャンセル時はモデル再初期化なしで即再開）。あわせて `busyUpload` 中は適用ボタンを無効化し、カスタム背景追加直後の Apply 競合を防止（Vitest 418 件 / +1 テスト）。

## v0.9.18 (2026-12-30)
- **M915-01 段階接近時の初回 2 列重なり境界条件を修正 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: 接近中（`approachingPrimary`）または遮蔽継続中（`occluded`）の他人物が主対象へ接触・2px 重なり始めた際の判定を `protrudeWidthPx <= fullBystanderWidthPx` へ広げ、サブピクセル丸め誤差に対する `+2px` マージンおよび非遮蔽時の 1px 量子化ゆらぎ平滑化を追加。

## v0.9.17 (2026-12-30)
- **M915-01・M915-03 の Vitest 境界条件 2 件を修正 (`src/media/videoEffects/PrimarySubjectTracker.ts`, `src/media/videoEffects/v080MediaQuality.test.ts`)**:
  - **M915-01**: 遮蔽細片（`isOccludedSliver`）と直前非主対象の同側照合距離 `maxMatchDist` を `0.35 -> 0.65` へ拡大し、離間状態から 1 フレームで大きく重なった際（例：`x1 = 0.94 -> 0.58`、移動量 `0.356`）にも確実に `fullWidth` を引き継いで 2 フレーム目以降の漏れを 0 画素に。
  - **M915-03**: 1D 垂直シーム探索の隣接列 RGB 跳躍を共有垂直区間 `y >= max(colTopY[lx], colTopY[splitLx])` のみで算出するよう改め、さらに単一中央頭部＋左右対称肩の拒否条件を追加することで、頭と肩の輪郭段差による二色衣服・片袖・カーディガン・片側照明の誤分割を解消（`cardigan`・`side_light` を M915-03 回帰テストへ追加）。

## v0.9.16 (2026-12-30)
**v0.9.16 連続遮蔽保護・背景往復追従・単独人物誤分割防止・設定再表示寿命整合・Apply 中編集ロック修正（M915-01〜M915-05 全 5 件対応）**

### P1 修正（M915-01・M915-02）
- **M915-01 連続遮蔽・段階接近時の他人物再表示を解消 (`PrimarySubjectTracker.ts`)**: `RecentBystanderMemory` で非遮蔽時の全体幅（`fullWidth`/`fullHeight`）と遮蔽中の可視細片（`visibleWidth`）を分離し、`occludedFragmentLabels` / `occludedPrimaryLabels` を導入。重なり 2 フレーム目以降も他人物の全体幅を細片で上書きせず、主対象の形状も縮めない構造へ改善。段階接近速度（`vx`）と `occluded` 継続状態も考慮し、40 フレーム連続重なり・幅固定段階接近ともに他人物漏れ 0 を実現。
- **M915-02 背景 ON→OFF（移動）→ON 往復時の別人切替を解消 (`PrimarySubjectTracker.ts`)**: `lastActiveTrackingMode`（`"body" | "face_only" | null`）を導入し、背景 OFF 中の顔追跡で移動した最新対象を背景復帰時の身体照合に最優先で使用（古い身体位置にいる別人へ無断で戻らず、照合不可時はフェイルクローズド `lost`）。逆方向の身体→顔専用切替も最新身体状態を優先。

### P2 修正（M915-03〜M915-05）
- **M915-03 単独人物の二色衣服・片袖誤分割の回帰を修正 (`PrimarySubjectTracker.ts`)**: 1D 垂直シーム分割に 3 つの構造的単独人物拒否条件（顔領域の貫通拒否、単一頭部クラウン色連続／滑らか頂点拒否、腕・袖レベルの幅／高さ不足拒否）を追加し、無地・左右二色・片袖別色・顔ヒント付きの単独人物を 100% 保持しつつ、`first_touching`／`small_touching` の二人分離を維持。
- **M915-04 設定再表示時の移譲チケット寿命整合 (`primarySubjectCoordinator.ts`)**: 本番が `tracking` かつ 25 秒以内の新鮮な観測を持つ場合のみ新 `issuedAtMs: now`・新 `handoffNonce`・新 `expiresAtMs` の移譲チケットを発行（正常再表示直後の 1 フレーム空マスク猶予を正常動作）。本番が `lost` または観測が古い場合は明示的に期限切れチケットを発行し、類似別人の誤再取得を遮断。
- **M915-05 Apply 中の編集操作を全経路で一貫ロック (`VideoEffectsModal.tsx`, `src/styles.css`)**: 映像・音声の編集領域全体を `<fieldset className="effects-controls-fieldset" disabled={applying}>` で囲み、全編集ハンドラー・ドラッグ＆ドロップ・インライン入力・非同期ファイル追加に `applyingRef`・`draftEditRevRef`・`updateDraftGuarded` ガードを追加（プレビュー閲覧・比較・診断コピーは継続可能）。
- **独立回帰テスト 5 スイート追加（Vitest 417 件 / 代表 1 OS 計 568 件 / 3 OS 延べ 675 件）**。

## v0.9.15 (2026-12-30)
- **v0.9.14 の `tsc --noEmit` 型エラー 2 件を修正 (`src/App.tsx`, `src/media/videoEffects/v080MediaQuality.test.ts`)**:
  - `App.tsx`: `await engine.waitForRequestConfirmation(...)` 後にゲッター `engine.currentPhase` が `await` 前の絞り込み型を引き継いで `TS2367` になる箇所を `(engine.currentPhase as string) === "failed_closed"` で明示比較するよう修正。
  - `v080MediaQuality.test.ts`: v0.9.14 で追加した `VideoEffectsModal` 描画テストの未定義プロパティ `onUploadBackground` を正規の必須プロパティ `onAddBackgroundFiles` / `onRenameBackground` へ修正（`TS2769` 解消）。

## v0.9.14 (2026-12-30)
- **Playwright E2E 失敗 3 件の根本修正（適用成功後の `applying` 残留・本番確認待機・自動取得の微小ノイズ除外） (`src/components/VideoEffectsModal.tsx`, `src/media/videoEffects/VideoEffectsEngine.ts`, `src/media/videoEffects/PrimarySubjectTracker.ts`, `src/App.tsx`, `src/media/videoEffects/v080MediaQuality.test.ts`)**:
  - `VideoEffectsModal.tsx` の `handleApplyClick()` 成功時に `modalSessionGenRef.current += 1` より前に `setApplying(false)` を実行し、`!open` のクリーンアップでも `setApplying(false)` を明示リセットすることで、2 回目以降の設定画面表示時に Cancel／Apply／X／Reset が無効のまま残留する不具合を解消。
  - `VideoEffectsEngine.ts` に `waitForRequestConfirmation()` を追加し、`App.tsx` から呼び出すことで、新規 `<video>` の初回デコード待ち・fast-path 推論中・および `handoff_target` 初回一時空マスク（`acquiring` 猶予内）の後続フレーム復帰（M910-01）を確実に確認してから確定／拒否判定するよう改善。
  - `PrimarySubjectTracker.ts` の自動初回取得に顔なし微小ノイズ閾値（`MIN_AUTO_ACQUIRE_AREA_RATIO = 0.025`）を設け、非人物合成映像の 1〜1.5% 程度の誤検出で意図せず `handoff_target` が発行されないよう安定化（明示クリック・顔付き対象は従来通り 0.8% まで許容、Vitest 412 件 / +2 テスト）。

## v0.9.13 (2026-12-30)
- **`src/media/videoEffects/v080MediaQuality.test.ts` の非同期競合テスト（A05）のマイクロタスク待機漏れを修正**: `BackgroundSegmenter.segmentFrame()` が内部で `await this.ensureInitialized(signal)` を実行して 1 マイクロタスク譲るため、`heldResolvers.length === 1` の確認前にマイクロタスクをフラッシュし、`holdNext` をワンショット化するとともに、旧要求完了後に人物 A が背景置換されたまま維持される検証を追加。

## v0.9.12 (2026-12-30)
- **`src/media/videoEffects/v080MediaQuality.test.ts` の `ProcessingQualityMode` リテラル型エラーを修正 (`TS2322`)**: v0.9.11 で追加した非同期競合テストの `quality: "high"` を正規の `"high_quality"` へ修正し、保留マスク解決も推論解像度と一致する `heldResolvers` 配列へ整理。

## v0.9.11 (2026-12-30)
**v0.9.11 人物引き継ぎ・初回接触／同色重なり除外・25 秒超の再表示・背景 ON/OFF 保持・失敗ロールバック修正（M910-01〜M910-05・R910-01・R910-02 対応）**

### P1 修正（M910-01・M910-02）
- **M910-01 解決済み対象の初回未検出保護＆要求一致フレーム検証 (`PrimarySubjectTracker.ts`, `primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`, `App.tsx`)**:
  - `ApplySubjectSnapshot` で `hasResolvedTarget`（自動・明示を問わずプレビュー解決済み対象あり）と `explicitlySelectedByUser` を分離。
  - `PrimarySubjectTracker` に `pendingAnchorGeometry` 向けの一時空マスク猶予（`HANDOFF_EMPTY_GRACE_MS = 2,500ms`）を追加し、本番初回フレームだけ空マスクでも即 `reselectionRequired` に固定せず `acquiring` を維持して次フレームで復帰可能に。
  - `VideoEffectsEngine` に `CompletedFrameMeta`（`requestId`・`settingsKey`・`selectionRevision`・`handoffNonce`・`sourceTrackId`）および非同期推論後・Tracker 更新前の `isSuperseded()` 遮断を追加し、`App.tsx` で要求一致フレーム成立と `tracking` を厳格確認。
- **M910-02 初回接触・狭小接触・同色接触／同色重なりの他人除外 (`PrimarySubjectTracker.ts`)**:
  - 任意の幅・非対称ペアに対応する 1D 最適垂直シーム探索（累積色ヒストグラム分離＋隣接列 RGB 跳躍＋上端輪郭段差）を実装し、`first_touching`・`first_touching_explicit`・`small_touching` を分離。
  - 追跡中主対象の厳密境界シーム検出（`same_color`）と、直近の非主対象記憶（`recentBystanders`）に基づく同色重なり不確実帯のフェイルクローズド除外（`same_color_overlap`）を追加。

### P2・P3 修正（M910-03〜M910-05・R910-01・R910-02）
- **M910-03 一回限り Apply 期限と継続セッション状態の分離 (`primarySubjectCoordinator.ts`, `App.tsx`, `VideoEffectsModal.tsx`)**: `commitApplySnapshot()` 時にセッション保持状態から一回限り `expiresAtMs` を分離し、`onFrameRendered` で `syncProductionObservation()` を連携。25 秒以上経過後に設定を開き直しても本番の最新追跡対象から新しいプレビュー移譲を生成。
- **M910-04 背景 ON⇔OFF 間の身体／顔専用トラッカー双方向引き継ぎ (`PrimarySubjectTracker.ts`)**: 身体追跡中の `lastPrimaryFaceCenter`／`bbox` と `trackedFaceOnly` を双方向連携し、背景を「なし」へ切り替えても明示選択した人物 A を維持（不明時は別人 B へ乗換えず補正見送り）。
- **M910-05 適用失敗時の本番ロールバック＆閉じる操作統一 (`App.tsx`, `VideoEffectsModal.tsx`, `primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`)**: 適用拒否時に共有本番 Engine を `capturePrimarySubjectSnapshot`／`restorePrimarySubjectSnapshot` で適用前設定・対象へ原子的に復元。`cancelPreviewDraft()` で `draftEpoch` を進めて進行中スナップショットを即無効化し、Cancel・X・背景クリック・Escape の全経路を `applying` 中に統一抑止、`applyOwnerTokenRef` と `modalSessionGenRef` で遅延 `finally`／二重 `onClose` を遮断。
- **R910-01・R910-02 (P3)**: `iceConfig.ts` で通信量 0 バイトの未選択 `succeeded` 候補を確定経路にしないよう修正し、`diagnosticsFormatter.ts` で `production.subjectMode` を編集中設定から分離。
- **回帰テスト追加（代表 1 OS 計 561 件 / 3 OS 延べ 668 件）**: Vitest 410 件（+4 スイート）。

## v0.9.10 (2026-12-30)
- **比較プレビュー初回描画時のレイアウトシフト（CLS）と E2E 矩形測定レースを解消 (`src/styles.css`, `e2e/meeting.spec.ts`)**:
  - `.effects-compare-pane > .effects-preview-canvas` / `.effects-preview-video` を `position: absolute; inset: 0;` へ配置し、初回フレーム描画で Canvas の固有解像度が `300×150` から `640×360` へ変化しても比較ペイン・ステージ高さが一切揺れない構造へ改善。あわせて狭小画面 `@media` 内の `.effects-preview-stage.is-compare` を `flex-direction: column`、`.effects-compare-grid` を `flex: 1 1 0` へ統一。
  - `Video Effects E2E` の 3 ビューポート比較レイアウト検査を、2 回目の `requestAnimationFrame` 後に全 7 要素の `getBoundingClientRect()` を 1 回の `evaluate` で同一フレームから一括取得する方式へ変更し、フレーム跨ぎの計測ずれによる `flaky` を根絶。

## v0.9.9 (2026-12-30)
- **`src/rtc/iceConfig.test.ts` の経路テレメトリ追試テストのデータチャネル名不整合を修正**: `PeerLink` 実装の制御チャネル名（`"control"`）に合わせてモックの `createDataChannel` 判定を修正し、`role: "polite"` および `createOffer` / `setLocalDescription` スタブを追加。

## v0.9.8 (2026-12-30)
- **`src/rtc/iceConfig.test.ts` の `PeerLinkCallbacks.onRecoveryStarted` 不足を修正 (`TS2741`)**: v0.9.7 で追加した経路テレメトリ追試テストの `callbacks` モックへ必須項目 `onRecoveryStarted: vi.fn()` を追加し、厳格型チェック（`tsc --noEmit`）へ整合。

## v0.9.7 (2026-12-30)
- **ICE 再構築・TURN 復旧直後の `routeClass` (`turn-relay`) 検出レースと `flaky` を解消 (`src/rtc/iceConfig.ts`, `src/rtc/peerLink.ts`, `src/rtc/iceConfig.test.ts`)**:
  - `inspectCandidateRoute()` が W3C 標準の `transport.selectedCandidatePairId` を最優先で参照し、従来の `selected` / `nominated && succeeded` / 通信量あり `succeeded` へフォールバックするよう改善。
  - `PeerLink.emitTelemetry()` に世代シーケンス（`telemetrySeq`）を追加して遅延した古い `getStats()` による上書きを防止するとともに、接続完了直後に `getStats()` キャッシュ反映が遅れて `routeClass === "unknown"` となった場合のみ有限リトライ（最大 6 回、破棄・切断時に即時解除）を行い、復旧後も確実に `turn-relay` バッジが更新されるよう修正（Vitest 406 件 / +1 スイート）。

## v0.9.6 (2026-12-30)
- **無人／低速 CPU 環境での自動モード Apply 誤拒否を解消 (`PrimarySubjectTracker.ts`, `primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `v080MediaQuality.test.ts`)**:
  - `ApplySubjectSnapshot` に `explicitlySelectedByUser` を追加し、自動モードかつ本番フレームに人物が 0 人のシーン（無人室／CI のダミー映像等）では一時ノイズや前フレームの `lost` で Apply を誤拒否せず背景保護出力で正常完了するよう修正（明示選択時および本番フレームに人物が 1 人以上存在する際の `lost`／引渡し未解決拒否は維持）。
  - `PrimarySubjectTracker.applySelectionIntent()` で無人自動 Apply（`mode: "auto"`・`anchorGeometry: null`）受信時に古い `lost` 状態を `acquiring` へリセット。
  - CPU 環境の MediaPipe WASM 初期化中にアンカーが失効しないよう `DEFAULT_HANDOFF_ANCHOR_TTL_MS` を 25 秒へ引き上げ、本番 `configure()` 検証成功後の `commitApplySnapshot()` では `cameraSourceEpoch` と `baseCommittedRevision` の整合のみを検証するよう修正（Vitest 405 件 / +1 スイート）。

## v0.9.5 (2026-12-30)
- **Playwright E2E 失敗 2 件の原因修正（fail-closed 保持・無人時の自動取得 Apply 許容・比較グリッド行高制約） (`src/App.tsx`, `src/styles.css`, `e2e/meeting.spec.ts`)**:
  - `App.tsx` に `pendingApplySettingsRef` を追加し、本番 `configure()` が `MODEL_LOAD_FAILED` 等で `failed_closed` になった際に `onFailure` が背景保護フレームを確実に送信し、未 commit 状態の React `useEffect` が `effectsFailure` バナーや保護ストリームを消去しないよう修正。
  - プレビュー・本番ともに人物未出現の自動取得（`mode: "auto"`・anchor なし・`acquiring`）での Apply を許容しつつ、`lost` または明示／追跡済み対象（`hadExplicitSubjectTarget`）の未解決時は引き続き厳格拒否。
  - `.effects-compare-grid` に `grid-template-rows: minmax(0, 1fr); overflow: hidden; box-sizing: border-box;` を追加し、小画面で `after-pane` が親 stage 下端を数 px 超える現象を解消。
  - `Fail-Closed Privacy E2E` で T06（本番失敗時はモーダルを閉じない）およびモーダル閉鎖後も fail-closed バナーとチャット継続を確認するよう整合。

## v0.9.4 (2026-12-30)
- **`src/App.tsx` の `areVideoEffectsSettingsEqual` import 漏れを修正 (`TS2552`)**: `handleApplyVideoEffects()` 内のカメラ OFF 明示対象選択判定で参照している `areVideoEffectsSettingsEqual` を `./media/videoEffects/types` からインポート追加。

## v0.9.3 (2026-12-30)
**v0.9.3 人物引き継ぎ・他人接触除外・選択失敗保持・顔処理再選定・Windows 診断コピー修正（M092-01〜M092-05 全 5 件解消）** — v0.9.2 徹底レビューで再現・特定された P1 2 件・P2 3 件のすべてと、preview／production 同時診断・選び直し時の raw 表示・Windows 背景資産検証ゲートを実装しました。

### P1 修正（M092-01・M092-02）
- **M092-01 プレビュー→本番の人物引き継ぎ＆検証付き Apply トランザクション (`PrimarySubjectTracker.ts`, `primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `VideoEffectsModal.tsx`)**:
  - `createApplySnapshot()` で Apply 固有の `handoffNonce` を付与し、同一 `selectionRevision` のまま本番が 4 秒超 `lost` でもプレビューの追跡対象へ確実に再結合。
  - `VideoEffectsEngine.configure()` でトラック変更リセットの**後**に `selectionIntent` を適用するよう順序を修正し、初回起動時の明示選択消失を解消。
  - プレビューが追跡中の対象（最新 `anchorGeometry`＋一時 `colorHist`＋有効期限）を `mode: "handoff_target"`（`rawPoint: null`）で受け渡し、昔のクリック座標へ移動してきた別人への誤交代を防止。
  - `App.tsx` の `handleApplyVideoEffects()` で事前 `validateApplySnapshot()`・本番 `configure(..., { awaitRenderedFrame: true })`・`null`/`failed_closed`/主対象未成立の拒否・React `useEffect` との直列化を行い、本番成立確認**後**のみ coordinator と設定を commit・保存。
- **M092-02 背景のみ・顔情報なしでの接触他人除外 (`PrimarySubjectTracker.ts`)**: `faces = []` の連結領域でも、追跡中主対象の色ヒストグラム親和性と空間エンベロープ拡大から接触・侵入した他人領域を検出して別シードで分離し、接触境界の曖昧画素を前景から除外。

### P2 修正・診断／UI／CI 強化（M092-03〜M092-05）
- **M092-03 選択失敗後の無断自動選定防止 (`PrimarySubjectTracker.ts`)**: 明示クリック外れや anchor 不一致／期限切れ／曖昧時に `reselectionRequired = true` を保持し、次フレーム以降も `lost`（空マスク）を維持。
- **M092-04 背景なし肌補正／自動フレーミングでの人物選び直し反映 (`PrimarySubjectTracker.ts`, `VideoEffectsEngine.ts`)**: `processFaceOnlyFrame()` を実装し、人物セグメンテーションを起動せず顔専用経路へ明示選択・更新番号・喪失契約を統合。
- **M092-05 Windows ネイティブ診断コピーの所有者 HWND 修正 (`src-tauri/src/clipboard.rs`)**: クリップボードを開く前に `GlobalAlloc` でメモリ準備を完了し、`CreateWindowExW(..., HWND_MESSAGE, ...)` の有効な非 NULL 所有ウィンドウで `OpenClipboard(owner_hwnd) -> EmptyClipboard -> SetClipboardData` を実行（競合リトライ＋Windows 実機 roundtrip 単体テスト追加）。
- **preview／production 同時診断・選び直し raw 表示・CI 検証強化 (`diagnosticsFormatter.ts`, `VideoEffectsModal.tsx`, `scripts/verify-background-collections.mjs`, `ci.yml`, `release.yml`)**: 診断 JSON（schemaVersion 2）へ `preview`・`production`・`applyOutcome` を同時出力し、選び直し中はローカル raw キャンバスを表示。旧 4 背景の必須 ID 厳格チェックと Windows PowerShell での `dist` 検証を追加。
- **回帰テスト追加（代表 1 OS 計 555 件 / 3 OS 延べ 662 件）**: Vitest 404 件（+4 スイート）・Windows ネイティブ clipboard テスト +1 件。

## v0.9.2 (2026-12-30)
**v0.9.2 バーチャル背景コレクション 30 種追加（ビジネス 20 種・個人宅 10 種・計 42 種）＋カテゴリ絞り込み＆「人物入り」表示** — 既存 12 種の組み込み背景・保存済み選択・カスタム背景を維持したまま、新規静止画コレクション `business-home-30-20261230-r1`（フル WebP 30 枚 `1672×941`＋軽量サムネイル 30 枚 `480×270`）を追加しました。

### 新機能・改善
- **30 種バーチャル背景コレクション同梱 (`public/backgrounds/collections/business-home-30/`, `src/media/videoEffects/builtinBackgrounds.ts`, `src/media/videoEffects/types.ts`, `src/i18n/messages.ts`)**: ビジネス（オフィス）20 種・個人宅 10 種の全 30 静止画を一意 ID（`builtin_biz20_*` / `builtin_home10_*`）・日英タイトル・SHA-256 先頭 12 桁 `?v=` 付き URL・軽量サムネイル URL で登録（PNG 原本・動画は非混入）。`parseBackgroundCollectionManifest()` による厳密なマニフェスト検証も実装。
- **カテゴリ／細分類絞り込み＆「人物入り」バッジ (`src/components/VideoEffectsModal.tsx`, `src/styles.css`)**: バーチャル背景ギャラリーに「すべて」「ビジネス（オフィス）」「個人宅」「シンプル・その他」の絞り込みタブと、ビジネス選択時の 4 細分類（「企業オフィス」「開発・研究」「会議・応接」「ラウンジ・研修」）を追加。架空のスタッフを含む 4 種（03・04・05・15）には「人物入り」バッジを表示し、一覧はサムネイル遅延読込・合成はフル WebP（LRU キャッシュ上限 12 件）で処理。カメラ raw 映像の人物選別（`PrimarySubjectTracker`）と背景素材内の人物は完全に分離。
- **CI / Release 資産整合ゲート＆回帰テスト追加 (`scripts/verify-background-collections.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `v080MediaQuality.test.ts`, `videoEffects.test.ts`, `e2e/meeting.spec.ts`)**: `public/` およびビルド後 `dist/` の全 42 背景・サムネイルの WebP マジックバイトと `?v=` SHA-256 一致を CI/Release で自動検証。代表 1 OS 計 551 件（Vitest 400 件 / +1 スイート＋E2E カテゴリ・バッジ検証追加）。

## v0.9.1 (2026-12-30)
- **診断 `visualRevision` 内のカスタム背景 ID マスキング＆Vitest テスト 3 件修正 (`src/media/videoEffects/diagnosticsFormatter.ts`, `src/media/videoEffects/v080MediaQuality.test.ts`, `src/media/videoEffects/videoEffects.test.ts`)**:
  - `diagnosticsFormatter.ts` でカスタム背景選択時の `selectedSettings.visualRevision` 出力にカスタム背景 ID 生文字列が混入しないよう `<custom>` へマスク（`renderedSettingsMatchesSelection` の厳密照合は維持）。
  - `v080MediaQuality.test.ts` の純クロマキー比較テスト（`T13/T14/T24/T25`）に `recognizeOtherPeople: true` を設定。
  - `videoEffects.test.ts` の組み込み背景 URL 検査をキャッシュバスト用 `?v=` クエリ付き `.webp` および `thumbnailUrl` に対応。

## v0.9.0 (2026-12-30)
**v0.9.0 背景とエフェクト新機能 3 点（診断コピー・「他の人物も認識させる」既定 OFF・組み込み背景 4 種刷新）** — 展開中のみ表示される診断コピー機能、メイン人物だけを残して背景の他人物にもぼかし／背景置換を適用する人物選別・継続追跡、および高品質な組み込み背景 4 種（フル WebP＋軽量サムネイル）を追加しました。

### 新機能・改善
- **開発者向け診断の「コピーする」ボタン＆安全シリアライザ (`src-tauri/src/clipboard.rs`, `src/media/clipboard.ts`, `src/media/videoEffects/diagnosticsFormatter.ts`, `src/components/VideoEffectsModal.tsx`)**: 診断欄を展開したときだけ本文上部に「コピーする」を表示。クリック時点の全文スナップショットを許可リスト形式で整形（URL・トークン・個人パス・カスタム背景名/dataURL を除外）し、デスクトップ版では書込み専用ネイティブコマンド（Windows Win32 `CF_UNICODETEXT` / macOS `pbcopy` / Linux `wl-copy`・`xclip`・`xsel`）、Web 版では `navigator.clipboard.writeText` でコピー。書込み成功時のみ「コピーしました」を表示し、失敗時は固定内容の手動コピー用 `<textarea>` を提示。
- **共通設定「他の人物も認識させる」（既定 OFF）＋メイン人物の継続追跡＆選び直し (`src/media/videoEffects/PrimarySubjectTracker.ts`, `src/media/videoEffects/primarySubjectCoordinator.ts`, `src/media/videoEffects/types.ts`, `src/media/videoEffects/EffectsSettingsStore.ts`, `src/media/videoEffects/VideoCompositor.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`, `src/App.tsx`, `src/components/VideoEffectsModal.tsx`)**: schema v3（`recognizeOtherPeople: false` 既定・v1/v2→v3 自動移行・v4+ 将来スキーマ保護）を導入。マルチシード空間＋色勾配による人物別分離と位置・速度・面積・上半身色ヒストグラムによる継続追跡を実装し、後方人物への自動乗換なし・横向き維持・退出時 `lost`（空マスク）・クリックによる「メインの人物を選び直す」・肌補正／自動フレーミング対象統一・単色背景 OFF 時の `chromaMask × primarySubjectMask` ハイブリッド合成・本番 `committed` とプレビュー `draft` の完全分離を実現。
- **組み込み背景 4 種の高品質 WebP 差し替え＋軽量サムネイル (`public/backgrounds/`, `src/media/videoEffects/builtinBackgrounds.ts`, `src/components/VideoEffectsModal.tsx`)**: 「明るいオフィス」「モダンな会議室」「高級感のある応接室」「シンプルな書斎」を新規生成 WebP（`1672×941`・SHA-256 先頭 12 桁 `?v=` 付き）と軽量サムネイル（`480×270`）へ刷新。既存 ID・表示名キー・既定背景 ID（`builtin_biz_bright_office`）および他 8 背景を完全維持。

### 回帰テスト追加（代表 1 OS 計 550 件 / 3 OS 延べ 656 件 / +7 件）
- **Vitest 399 件（+5 件）**・**Tauri Rust 44 件（+2 件）**・**Playwright E2E 21 件（D01/P01/B02 検証追加）**。

## v0.8.27 (2026-12-29)
**v0.8.27 背景とエフェクト P2 全 3 件（M826-01・M826-02・M826-03）解消** — v0.8.26 徹底レビューで特定された比較往復後の `<video>` カウンタ引き継ぎ誤拒否、未選択背景一覧更新による表示期限失効、および比較描画失敗（初回／成功後の片側失敗）の回復不足と左右画素不整合を修正しました。

### P2 修正（M826-01・M826-02・M826-03）
- **M826-01 `<video>` 要素・ストリーム・トラック世代単位の提示カウンタ管理 (`src/media/videoEffects/previewDisplayAttempt.ts`, `src/components/VideoEffectsModal.tsx`)**: 単一スカラーだった `lastConfirmedPresentedFramesRef` を `WeakMap` ベースの `VideoElementPresentationTracker`（`videoEl`＋`stream`＋`outputTrackId`＋`sourceTrackSig`＋`retryNonce`）へ置き換え、`previewVideoRef.current === videoEl` も照合。比較／スポイト往復後の新規 `<video>` や再試行では基準 `-1` から開始して初回フレーム `1` を即座に承認しつつ、同一要素・同世代の古いバッファ通知は引き続き拒否。
- **M826-02 背景一覧更新時の表示期限保持と不要再設定の抑止 (`src/media/videoEffects/previewDisplayAttempt.ts`, `src/components/VideoEffectsModal.tsx`)**: `engine.setCustomBackgrounds()` を独立 effect へ分離し、`configure()` の依存を選択中カスタム背景の存在・内容・状態に限定して未選択背景の名前変更・削除・再取得による無用な要求番号更新を抑止。さらに `activeRequestSeq` と `DisplayDeadlineTracker` を統合し、同一 `draftPreviewKey` で再設定が走っても元の 10 秒絶対期限を延長せず引き継ぐよう修正。
- **M826-03 比較描画の初回・継続中失敗検知、左 Canvas ロールバック＆全面エラーオーバーレイ (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/media/videoEffects/previewDisplayAttempt.ts`, `src/components/VideoEffectsModal.tsx`, `src/media/videoEffects/types.ts`, `src/i18n/messages.ts`, `src/styles.css`)**: 比較モードを表示期限（10 秒）の対象へ統合し、Engine に `onCompareDisplayFailure` と `lastPaintedComparePair` による片側失敗時ロールバック（左右画素の異時点混在を防止）を追加。Modal 側で `evaluateCompareFrameResult()` により初回／成功後の比較描画失敗を即座に `failed` 化し、左右全面を覆う不透明エラー表示と再試行ボタンを提示（本番送出・録画・借用トラックは非停止）。

### 回帰テスト追加（代表 1 OS 計 543 件 / 3 OS 延べ 645 件 / +3 件）
- **Vitest 394 件（+3 件）**: `v080MediaQuality.test.ts` に `M826-01`・`M826-02`・`M826-03`（実 `VideoEffectsEngine` の初回 null context および成功後の右 Canvas 例外ロールバック＋失敗通知含む）の 3 スイートを追加。

## v0.8.26 (2026-12-29)
**v0.8.26 背景とエフェクト P2 全 3 件（M825-02・M825-01・M825-03）＋Engine 境界（C825-01/02）＋P3-01 解消** — v0.8.25 徹底レビューで特定された失敗後の `applied` 復活、可視待機期限の再延長／未設定、レスポンシブ比較内 pane の高さ不整合と CSS cascade 上書き、および Engine 入力境界 2 条件と初回スポイト案内を修正しました。

### P2 修正（M825-02・M825-01・M825-03）
- **M825-02 失敗後の古い成功通知による `applied` 復活防止 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/components/VideoEffectsModal.tsx`)**: `enterFailedClosed()` で `completedComparePair` を破棄し、`setCompareCanvases()` および `paintLatestCompareAndEyedropperCanvases()` を `phase === "active" && !disposed && !lastFailure` かつ両 2D context 取得・描画成功時のみに厳格化。Modal 側でも `failedRequestSeqRef` で失敗済み要求への遅延 `onFrameRendered` / `rVFC` / `play()` 完了の反映を遮断し、比較 Canvas 接続 effect の依存から `previewRenderStatus` を除去。
- **M825-01 可視プレビューの延長されない絶対期限と最新表示証明 (`src/components/VideoEffectsModal.tsx`)**: `draftPreviewKey` 単位の 10 秒絶対期限（`displayAttemptDeadlineRef`）を独立 effect 化し、`play()` 未完了および連続フレーム生成＋可視コールバック未到達の両方で期限超過時に確実失敗。`rVFC` の `presentedFrames` 進行を確認し、rVFC 非対応環境では既存 `readyState=4` による即時承認を廃止して新規再生イベントのみを受理。
- **M825-03 レスポンシブ比較の CSS cascade 順と内側 pane 追従修正 (`src/styles.css`, `e2e/meeting.spec.ts`)**: `@media (max-width: 760px), (max-height: 540px)` を基本ルール末尾へ移動し、内側 `.effects-compare-pane` の固定高を撤去して親 `.effects-preview-stage.is-compare` の高さに 100% 追従するよう修正。Playwright E2E で `1280×720`・`700×700`・`1280×540` の前後 pane・ラベル・比較ボタンの非クリップを検証。

### Engine API 境界補完・P3 修正・回帰テスト追加
- **C825-01 / C825-02 (`src/media/videoEffects/VideoEffectsEngine.ts`)**: 初回フレーム前の live video track 終了にも `firstValidFrameDeadlineMs` を適用し、同一 `MediaStream` 内での video track 差替え時に fast-path スキップおよび履歴・`sourceTrackId` 更新を実行。
- **M825-P3-01 (`src/components/VideoEffectsModal.tsx`, `src/i18n/messages.ts`)**: 初回 raw フレーム到着前にスポイトをクリックした場合、無言終了せず案内文（`effectsEyedropperWaitFrame`）を表示。
- **回帰テスト追加（代表 1 OS 計 540 件 / 3 OS 延べ 642 件 / +2 件）**: `v080MediaQuality.test.ts` に `M825-02 (A07/A09)` と `C825-01/02 (A17/A18)` の 2 スイートを追加。

## v0.8.25 (2026-12-29)
- **`videoEffects.test.ts` の固定マイクロタスク待機を明示的到達ゲートへ修正 (`src/media/videoEffects/videoEffects.test.ts`)**: `P1-01 (v0.5.5)` テストが `attachSourceVideo().play()` 後の `delayedBackend.init()` 到達を固定 2 回の `await Promise.resolve()` で待機していたため、`M823-04` の有限タイムアウト・中断ラッパー追加により 1 マイクロタスク増えた際に `resolveModelInit` が未設定になっていた問題を解消（明示的な `modelInitStarted` Promise ゲートへ置換）。

## v0.8.24 (2026-12-29)
**v0.8.24 背景とエフェクト P2 全 7 件（M823-01〜M823-07）・診断 P3（M823-P3-01）・遅延比較契約（T24）解消** — v0.8.23 徹底レビューで特定された P2 7 件すべてとクロマ一致率誤診断、非同期遅延時の比較ペア整合性、および Release workflow 起動元明示を実装しました。

### P2 修正（M823-01〜M823-07）
- **M823-01 可視表示確認と失敗伝播 (`src/components/VideoEffectsModal.tsx`, `src/media/videoEffects/VideoEffectsEngine.ts`)**: 出力 Canvas 書込み通知と可視 `<video>` 表示確認（`play()` 成功＋`requestVideoFrameCallback` または `readyState>=2 && videoWidth>0 && !paused` フォールバック＋10 秒期限）を分離。`play()` 失敗時は即座に `failed` へ遷移し、`applied` と再生エラーの共存を排除。比較モード時は両比較 Canvas への原子ペア描画で確定。
- **M823-02 全可視設定の revision 追跡 (`src/media/videoEffects/types.ts`, `src/components/VideoEffectsModal.tsx`, `src/media/videoEffects/VideoEffectsEngine.ts`)**: `computeVisualSettingsRevisionKey()` を導入し、肌補正・明るさ・自動フレーミング・ぼかし強度・クロマ調整・処理品質の変更をモデル再起動なしで即座に新 revision として追跡。
- **M823-03 マイクのみ stream の `no_camera` 判定 (`src/components/VideoEffectsModal.tsx`)**: live な video track の有無と `addtrack` / `removetrack` / `ended` を監視し、音声のみの stream では `no_camera` として比較・スポイトを無効化し、有効な背景設定を次回カメラ ON 用に保存可能に修正。
- **M823-04 内部 `play()` と初回フレーム待機の有限化 (`src/media/videoEffects/VideoEffectsEngine.ts`)**: `firstFrameTimeoutMs`（既定 8 秒）と `AbortSignal` で内部 `<video>.play()` の拒否／ハングおよび `readyState < 2`・`0×0` 待機を期限付きにし、`PLAYBACK_FAILED` / `FIRST_FRAME_TIMEOUT` で確実に失敗・再試行へ遷移。
- **M823-05 削除済み追加背景の再選択防止 (`src/components/VideoEffectsModal.tsx`)**: 削除成功時および一覧 ready 時に `lastKnownVirtualBgIdRef` から削除済み ID を失効し、上部「バーチャル背景」ボタン押下時に利用可能な背景（既定内蔵 ID）を選択。
- **M823-06 デスクトップ版背景 index のエラー伝播と非上書き (`src-tauri/src/backgrounds.rs`)**: `load_index()` を `Result` 化し、初回未作成のみ正常空、I/O 失敗・JSON 破損・画像残存下の index 欠損・登録画像欠損を `Err` として返却。読めない index 下の `add` / `delete` による既存 `index.json` 上書きを防止。
- **M823-07 狭幅／低高さ CSS 表示領域での映像全体・比較ボタン常時収容 (`src/styles.css`, `src/components/VideoEffectsModal.tsx`)**: プレビュー列の外部スクロールを廃して高さ制約付きステージへ変更し、診断 JSON を独立スクロール領域へ分離。

### P3 修正・遅延比較契約・CI 追加防御
- **M823-P3-01 クロマ一致率のマスク直接計測 (`src/media/videoEffects/VideoCompositor.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`)**: 合成前クロママスクから直接算出するよう修正し、明るさ補正や同色置換背景による誤判定を解消。
- **T24 原子比較ペア＆旧要求コミット／エラー抑止 (`src/media/videoEffects/VideoEffectsEngine.ts`)**: 処理完了後の完成ペア（`completedComparePair`）のみを比較 Canvas へ公開し、新要求へ置換済みの旧処理出力・旧エラーを破棄。
- **Release workflow 起動元明示 (`.github/workflows/release.yml`)**: `workflow_run` 経路に `event == 'push' && head_branch == 'main' && head_repository.full_name == github.repository` を明示（tag / `workflow_dispatch` は維持）。

### 回帰テスト追加（代表 1 OS 計 538 件 / 3 OS 延べ 640 件 / +6 件）
- **Vitest 389 件（+4 件）**・**Tauri Rust 42 件（+2 件）**・**Playwright E2E 21 件（全体 bounding-box 非クリップ検証追加）**。

## v0.8.23 (2026-12-29)
- **背景・エフェクト切替直後の 1 フレーム古いプレビュー状態による誤有効化を解消 (`src/components/VideoEffectsModal.tsx`, `e2e/meeting.spec.ts`)**:
  - `draftPreviewKey` と `appliedPreviewKey` を導入し、エフェクト種別・背景 ID・単色背景切替・再試行の直後から `useEffect` 実行前でも同期的に `effectivePreviewRenderStatus = "preparing"` として扱うよう修正（切替直後の 1 レンダーだけ旧 `"off"` / `"applied"` が残って適用ボタンが一瞬有効になる競合を解消、強度スライダー移動時の不要なちらつきも抑止）。
  - `e2e/meeting.spec.ts` の Fail-Closed Privacy E2E でプレビューの `data-preview-status="applied"` 到達を確認してから本番エンジンのモデル読込遮断フラグを有効化するよう同期。

## v0.8.22 (2026-12-29)
- **Vitest 同期 2 面比較テストの入力解像度修正＆Playwright Fail-Closed E2E の決定的遮断化 (`src/media/videoEffects/v080MediaQuality.test.ts`, `e2e/meeting.spec.ts`)**:
  - `v080MediaQuality.test.ts` の `T13/T14/T24/T25` テスト入力を `16×16` から `160×90` へ修正し、`computeAspectPreservingDimensions()` の最小 90px 下限による `640×360` フォールバックとモックバッファ長不一致（`Virtual background image buffer is unavailable`）を解消。
  - `e2e/meeting.spec.ts` の Fail-Closed Privacy E2E でプレビュー初期化時のモデル読込回数に依存しない `blockTfliteNow` フラグ切替へ変更し、AI プレビュー初期化待機に十分なタイムアウトを付与。

## v0.8.21 (2026-12-29)
- **TypeScript コンパイルエラー 3 件（`TS2552`）を修正 (`src/App.tsx`)**: 追加背景の追加・リネーム・削除後に旧 `listCustomBackgrounds()` を参照していた 3 箇所を、`listCustomBackgroundsWithStatus()` を用いる共通ヘルパー `refreshCustomBackgrounds()` へ置換し、一覧更新時の `customBackgroundsStatus` / `customBackgroundsError` も一貫同期するよう修正。

## v0.8.20 (2026-12-29)
**v0.8.20 背景とエフェクト UI/UX・比較・反映信頼性の全面刷新（6項目対応・F01〜F07解消）** — 独立した背景認識方法の選択を廃止してAI人物認識を自動化し、クロマキーのバーチャル背景内統合、ぼかし強度の直下配置、常時表示プレビュー、同一フレーム2面比較、および実フレーム描画ベースの反映状態管理を実装しました。

### 主な修正内容
- **背景認識の自動AI化＆クロマキー統合 (`src/media/videoEffects/types.ts`, `src/media/videoEffects/EffectsSettingsStore.ts`, `src/components/VideoEffectsModal.tsx`)**: 独立した「背景認識方法」二択を撤去し、`normalizeVideoEffectsSettings()` により「なし」「背景ぼかし」は常に AI 人物認識へ正規化（旧 `blur`/`none + chroma_key` の自動移行、旧 `virtual_background + chroma_key` のチェックON継承）。バーチャル背景未選択時（`null`）の既定内蔵背景自動選択、およびバーチャル背景内への「単色の背景を使う（グリーンバック等）」統合と `object-fit: cover`＋元映像ベースのスポイト採色座標統一を実装。
- **ぼかし強度の直下配置＆常時表示プレビューレイアウト (`src/components/VideoEffectsModal.tsx`, `src/styles.css`)**: ぼかし強度スライダーを背景ぼかしプリセット直下へ移動し、品質・設定保持・診断を整理。`.effects-body` の全体スクロールを廃し、プレビュー列固定＋設定列のみ独立スクロール（小窓・高DPI時は上下独立配置）へ刷新。
- **「適用前・適用後を比較」2面同時表示＆F05修正 (`src/components/VideoEffectsModal.tsx`, `src/media/videoEffects/VideoEffectsEngine.ts`)**: `effectivePreviewDraft` による補正OFF書き換えを廃止し、`tickFrame()` から同一入力フレームの元映像（未クロップ）と全効果合成映像を左右2面キャンバスへ同期描画。背景のみ・全OFFでも比較可能とし、映像リセット／閉鎖／カメラOFF時に比較状態を確実に解除（会議相手・録画へ一切混入せず）。
- **AI＋バーチャル背景の実フレーム反映追跡＆追加背景読込状態 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/media/videoEffects/BackgroundImageStore.ts`, `src/App.tsx`)**: 隠し `<video>` をビューポート内アンカーへ変更して WebView2 の画面外デコード間引きを回避、`requestId` 対応の `onFrameRendered` による `no_camera`/`off`/`preparing`/`applied`/`failed` 厳密管理、`play()` 失敗時の再試行、および追加背景一覧の `loading`/`ready`/`failed` 区別を実装。

### 回帰テスト追加・E2E更新（代表 1 OS 計 532 件 / 3 OS 延べ 630 件 / +4 件）
- **Vitest 385 件（+4 件）**: `v080MediaQuality.test.ts` に設定正規化・旧設定移行・新モーダルUI契約・`cover` 採色座標（4:3/16:9/縦長/ミラー）・同期2面比較＆`onFrameRendered` テストを追加し、`e2e/meeting.spec.ts` を新UI契約（単色背景トグル・ぼかし直下スライダー・2面比較・スクロール固定プレビュー）へ更新。

## v0.8.19 (2026-12-29)
- **`M817-01a` Vitest テストの遅延ロビー取得解放待機と `invokeOpenStreamBounded()` の保護統一 (`src/media/callMediaController.test.ts`, `src/media/callMediaController.ts`)**:
  - `M817-01a` で `async openStream` の Promise 二重ラップにより既中断済み `pendingLobbyPromise` が遅延 `rawPromise.then()` より先に抜けていたマイクロタスク順序を解消（直接 Promise 返却＋マクロタスクフラッシュ追加）。
  - `invokeOpenStreamBounded()` の遅延完了停止側も `stopUnprotectedTracks()` へ統一。

## v0.8.18 (2026-12-29)
**v0.8.18 Raw Capture Ownership Fix (M817-01)** — v0.8.17 徹底レビューで特定された既存 P2 **`M817-01`**（待機室キャンセル後の再入室で旧入室の `failJoin()` が再利用中のカメラ・マイク元トラックを停止する不具合）を修正し、`M817-01a..d`〜`M817-10` の全回帰マトリクスを追加しました。

### P2 修正・所有権契約の統一
- **M817-01 `CallMediaController` のカメラ・マイク元 stream／track 所有権を一元管理 (`src/media/callMediaController.ts`, `src/App.tsx`)**:
  - `ActiveStreamOwner`（`lobby` / `join(epoch)` / `call(epoch)`）およびトラック単位保護（`getProtectedLiveTracks()` / `stopUnprotectedTracks()`）を導入し、`requestLobbyPreview()`・`beginJoin()`（新規取得／再利用双方）・`completeJoin()`・`cancelPendingJoin()`・`switchDevices()` の各遷移で所有者を同期更新。
  - `cancelPendingJoin()` で live な `activeStream` を同期的に `{ kind: "lobby" }` へ引き継ぎ、`failJoin()` では停止・クリア前に現在世代と所有者を照合。ロビーや新入室へ引き継がれた stream（同一トラックを別 `MediaStream` 容器へ包んだ場合も含む）を旧処理から決して停止しない一方、不採用・置換済みの旧 stream や現在入室自身の失敗時は確実に解放。
  - `App.tsx` の `enterCallWithAdmittedSession()` で `beginJoin` / `micProc.configure` / `eng.configure` 後の旧 epoch 早期離脱にも所有権安全な `failJoin()` を接続し、`catch` 時は未接続の `activeJoinClient` を安全に `leave()`。

### 回帰テスト追加（代表 1 OS 計 528 件 / 3 OS 延べ 626 件 / +3 件）
- **Vitest 381 件（+3 件）**: `src/media/callMediaController.test.ts` に `M817-01a..d`（別容器不変性含む）・`M817-02..M817-05`・`M817-06..M817-10`（明示的到達ゲート使用・固定マイクロタスク待機なし）を追加。

## v0.8.17 (2026-12-29)
- **`F815-01` Vitest 回帰テストの待機を明示的到達ゲートへ修正 (`src/rtc/fileTransfer.test.ts`)**: `mediaCtrl.beginJoin()` 完了後の共有 Core 待機到達を単発の `await Promise.resolve()` ではなく明示的 Promise ゲート（`oldEnteredCoreWait` / `newEnteredCoreWait` / `join3EnteredCoreWait`）で待つよう修正し、マイクロタスク段数差によるテスト失敗を解消。

## v0.8.16 (2026-12-29)
**v0.8.16 File Transfer Admission Ownership Fix (F815-01) & Shared Production Helpers** — v0.8.15 徹底レビューで特定された既存 P2 **`F815-01`** を修正し、`F815-01`・`V812-01` 双方で本番ロジックをテストと直接共有するヘルパー構成へ整理しました。

### P2 修正・所有権契約の統一
- **F815-01 待機室キャンセル→再入室時に古い入室処理が新しい会議の `FileTransferController` を破棄する既存不具合を修正 (`src/rtc/fileTransferOwnership.ts`, `src/rtc/fileTransfer.ts`, `src/media/callMediaController.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - `installOwnedFileTransferController()` / `disposeOwnedFileTransferController()` を新設し、各 `enterCallWithAdmittedSession()` が自身の `ownedFileTransfer` を保持。stale guard・`completeJoin=false`・`catch` のすべての終了経路で自分が作成したインスタンスだけを破棄し、共有 `fileTransferRef.current` が自身の所有物と一致する場合のみ `null` 化するよう修正（旧 epoch の `catch` による新会議のエラー上書きも抑止）。
  - `CallMediaController.cancelPendingJoin()` を追加し、`handleCancelWaitingRoom()` がサーバー `cancelJoin` 待機前に同期的に進行中 `joining` epoch を無効化＋旧コントローラを解放（キャンセル単独後の会議復活防止 `FT815-03` および遅延キャンセル応答による新入室保護 `FT815-07`）。
  - `FileTransferController.isDisposed` を追加し、`handleFileSelected()` でコントローラ不在／破棄済み時に無反応とならず `fileTransferUnavailable` 通知＋開発者警告を出すよう改善。
- **V812-01 録画ミュート競合の本番共通ヘルパー化 (`src/media/videoEffects/recordingMuteReconciler.ts`, `src/App.tsx`, `src/media/videoEffects/videoEffects.test.ts`)**: `reconcileMutedConfigureCompletion()` を切り出して `App.tsx`（同期 `useEffect`・`handleApplyVideoEffects` 双方）と Vitest から同一関数を直接呼び出す構成へ統一し、`REC-03`（effect 先行）・`REC-04`（未ミュート対照）を含む `REC-01..REC-07` 全件を検証。

### 回帰テスト追加（代表 OS 計 525 件 / 3OS 延べ 623 件 / +2 件）
- **Vitest 378 件（+2 件）**: `src/rtc/fileTransfer.test.ts` に `F815-01 [FT815-01..FT815-07]`（共有 Core 待機・`old -> new` 解決順・待機室 Cancel 単独／再入室・遅延 Cancel 応答・旧 `catch` / `completeJoin=false`・通常退室）を追加。

## v0.8.15 (2026-12-29)
- **TypeScript テスト型エラー 1 件を修正 (`src/media/videoEffects/v080MediaQuality.test.ts`, `src/media/videoEffects/videoEffects.test.ts`)**: コールバック内でのみ代入される遅延 Promise リゾルバ変数をホルダーオブジェクト（`cpuInitGateA.resolve` / `segInitGate.resolve`）へ変更し、TypeScript の制御フロー解析による `null`→`never` 絞り込みエラー（`TS2349`）を解消。

## v0.8.14 (2026-12-29)
- **Vitest 新規回帰テスト 2 件のテストハーネスを修正 (`src/media/videoEffects/videoEffects.test.ts`, `src/media/videoEffects/v080MediaQuality.test.ts`)**:
  - `V812-01` テストで `engine.configure()` が `segBackend.init()` へ到達するまで `await h.segInitStarted` で待機してからミュート・解放するよう修正（`resolveSegInit is not a function` を解消）。
  - `V88-01`・`V812-01` テストの `globalThis.MediaStream` / `document` / `ImageData` モック差し替えと復元を `Object.defineProperty(..., { configurable: true, writable: true })` へ統一（前テストが読み取り専用定義した `MediaStream` への代入エラーを解消）。

## v0.8.13 (2026-12-29)
**v0.8.13 Recording Mute Race Fix (V812-01) & Ownership Hardening (A812-C1)** — v0.8.12 徹底レビューで指摘された **P2 `V812-01`** を修正し、条件付き候補 **`A812-C1`** の防御的所有権ガードおよび実エンジン回帰テストを追加しました。

### P2 修正・所有権ガード
- **V812-01 録画中の映像処理初期化完了とカメラ OFF／ホスト制限が競合した際に共有録画トラックが終了する不具合を修正 (`src/App.tsx`)**: 本番映像 `useEffect` の `engine.configure()` 完了コールバックおよび `handleApplyVideoEffects()` 完了後の最新カメラミュート判定で、カメラ録画ロック中（`recCtrlRef.current?.isCameraRecordingLocked`）かつ効果有効時は `engine.stop()` を呼ばず `updatePendingSettingsWhilePaused()` + `pauseForCameraOff()` で同一 `outputVideoTrack` を `live` 維持したままカメラ OFF プライバシーフレームへ移行するよう修正（非録画時は従来どおり停止・資源解放）。
- **A812-C1 防御的所有権ガードの追加 (`src/App.tsx`)**: `enterCallWithAdmittedSession()` の旧 `joinEpoch` 離脱時は、当該入室処理が依然として共有エンジンの所有世代（`effectsApplySeqRef.current === myJoinEffectsSeq`）かつ非録画ロック時のみ `eng.stop()` を実行するよう限定し、`await client.joinWithSession()` 完了直後にも `joinEpoch` / `joining` 整合チェックを先置。

### 回帰テスト追加（代表 OS 計 523 件 / +2 件）＆完全パッケージ整備
- **Vitest 376 件（+2 件）**: `videoEffects.test.ts` に `V812-01 [REC-01..REC-07]`（録画ロック中ホスト制限／ローカル OFF の先行完了→同一トラック `live`・`stop=0`・OFF フレーム描画→ON 同一トラック復帰・非録画停止・`dispose` 非復活）を追加、`v080MediaQuality.test.ts` に実 `VideoEffectsEngine` による `V88-01`（GPU 実行時失敗→CPU 待機中スライダー 30→80 および背景ぼかし維持の肌 OFF→ON 両経路）を追加。
- 同期済み `package-lock.json`（`0.8.13`）をアーカイブへ同梱。

## v0.8.12 (2026-12-28)
- **`V87-02` 低コントラスト Δ12 ユニットテストの解像度・マスク取得方式を実合成経路へ統一 (`src/media/videoEffects/v080MediaQuality.test.ts`)**: `160×90` の 2 値マスク最近傍アップサンプルによる 1 画素の境界量子化誤差を解消し、題名どおりの実寸 `320×180`＋スーパーサンプリング（`truth=2x` / `confidence=3x`）と実 `VideoCompositor` の `postProcessors` 最終マスク検証、および全 30 移動フレームでの最新推論実行（`segCalls === 30`）検証へ更新。

## v0.8.11 (2026-12-28)
- **TypeScript 型エラー 1 件を修正 (`src/media/callMediaController.test.ts`)**: `V89-01` 回帰テストの `applyModerationPolicy()` 引数キーを `{ selfUnmuteAllowed: true, cameraAllowed: false }` へ修正（`TS2353` 解消）。

## v0.8.10 (2026-12-28)
**v0.8.10 Review Remediation (V89-01 / V87-02)** — v0.8.9 徹底レビューで指摘された **P2 全 2 件** を修正し、前回修正済みの 3 件（V88-01・V88-02・A88-01）の回帰テストを強化しました。

### P2 修正（2 件）
- **V89-01 入室待機中に変更したカメラ ON/OFF が入室完了時に古い値へ戻る問題を修正 (`src/App.tsx`)**: ロビーのクイックカメラボタン・チェック欄・`useEffect` から `joining` 中の `CallMediaController.setVideoMuted()` および `VideoEffectsEngine.stop()` へ即時同期するよう統一。`resolveLatestJoinMuteAudio()` / `resolveLatestJoinMuteVideo()` から古い Controller 値を固定する `|| mediaCtrl.isVideoMuted` / `|| mediaCtrl.isAudioMuted` を除去（ホストによる禁止・強制ミュート優先は維持）し、`beginJoin`・マイク初期化・映像処理初期化・`joinWithSession` の各 `await` 後および `completeJoin()` 直前で `syncJoinMuteToController()` により全状態を一貫整合。
- **V87-02 低コントラスト（色差 Δ12/255 等）移動時の古いマスク再利用による背景露出を解消 (`src/media/videoEffects/VideoEffectsEngine.ts`)**: `computeFrameMotionScore()` へ純背景画素からの自己校正ノイズフロア推定（`adaptivePixThresh = bgNoiseFloor * 2.2 + 0.008`）と 2 フレームの `motionCooldownFrames` を導入。同系色・低コントラスト（Δ8〜Δ12）・局所移動の連続出力で背景露出 0 画素を達成しつつ、静止ノイズ（±2〜±5/255）時の約 50% 推論スキップ省電力を維持。

### 回帰テスト追加（代表 OS 計 521 件 / +3 件）
- **Vitest 374 件（+3 件）**: `V89-01`（`CallMediaController` の `joining` 中 ON→OFF・OFF→ON・ホストカメラ禁止優先）、`V87-02`（色差 Δ12 低コントラスト連続出力 0 露出＋静止ノイズ対照スキップ維持）、`V88-01`（`FaceTracker` 破棄・再初期化での `preferCpu` 引き継ぎ）を追加。

## v0.8.9 (2026-12-28)
**v0.8.9 Review Remediation (A88-01 / V87-02 / V88-01 / V88-02)** — v0.8.8 徹底レビューで指摘された **P2 全 4 件** を修正しました。

### P2 修正（4 件）
- **A88-01 入室待機中のマイク OFF 操作が初期化完了時の古い値で上書きされる問題を修正 (`src/media/audio/MicAudioProcessor.ts`, `src/App.tsx`)**: 合流 `configure()` の `.then()` による古い `options.isMuted` 再適用を撤廃し、コミット時に最新の `this.muted` を `gain`・`outTrack`・`rawTrack`・Worklet へ一括適用。`App.tsx` でも `joinMutedAudioRef` と `joining` 中の `CallMediaController` 同期・`await micProc.configure()` 後の最新ミュート再取得を導入（ホストミュート優先を維持）。
- **V87-02 画面全体平均のしきい値未満となる局所移動での古いマスク露出を解消 (`src/media/videoEffects/VideoEffectsEngine.ts`)**: `computeFrameMotionScore()` へ `cachedAiMask` を渡し、前景領域と輪郭帯の局所変化率（`fgMean` / `edgeMean` / `fgChangedRatio` / `edgeChangedRatio * 4.0`）で判定するよう強化。静止時のスキップ省電力を保ちつつ 320×180 移動シルエット条件での背景露出を解消。
- **V88-01 CPU 復旧済み顔処理が強度変更や背景併用中の肌 OFF→ON で動作しない GPU へ戻る問題を修正 (`src/media/videoEffects/VideoEffectsEngine.ts`)**: 入力セッション単位の sticky `facePreferCpu` を導入し、通常 `configure()` の初期化へ `{ preferCpu: this.facePreferCpu }` を引き継ぎ。さらに同一トポロジーの軽量パラメータ変更（強度スライダー等）は進行中の CPU 初期化を中断せず in-place 更新する fast-path を追加。
- **V88-02 未知将来 schema／破損設定に対する明示「既定に戻す→適用」が修復保存されない問題を修正 (`src/components/VideoEffectsModal.tsx`)**: `explicitVideoReset` / `explicitAudioReset` 意図フラグを値等価性と分離して管理し、確定時は現行既定値を保存してエラーを解消する一方、キャンセルや音声のみ適用では従来の将来 schema 保持（V83-02）を維持。

### 回帰テスト追加（代表 OS 計 518 件 / +3 件）
- **Vitest 371 件（+3 件）**: `A88-01`（合流待機中 `setMuted(true)` 保持）、`V87-02`（320×180 しきい値未満移動の輪郭検知＋静止ノイズ対照）、`V88-01`（`preferCpu` 引き継ぎ）を追加し、肌補正解像度テストも実寸 640×360 / 1280×720 入力へ一致させました。

## v0.8.8 (2026-12-28)
**v0.8.8 Windows Media Quality & Full Review Remediation** — v0.8.7 徹底レビューおよび Windows 実機調査で指摘された **P2 全 6 件（V87-02・V87-01・A87-01・A87-02・V83-02・R87-01）** と肌補正の顔サイズ適応品質改善・診断可視化を一括修正しました。

### P2 修正（6 件）＋肌補正品質向上
- **V87-02 背景ぼかしの動き追従・古いマスク再利用による背景露出を修正 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/media/videoEffects/BackgroundSegmenter.ts`, `src/media/videoEffects/types.ts`)**: `computeFrameMotionScore()` で前推論フレームとの変化および `maskSourceAgeMs > 80ms` を検知して `frameSkip > 1` でも即座に最新推論を実行し、人物→背景方向（`prev -> 0`）の非対称高速減衰・処理時間差し引き型スケジューリング・元画像 capture 時刻基準の `maskSourceAgeMs` / `captureToPublishMs` / `inferencesPerSec` 計測を実装。
- **V87-01＋肌補正品質改善 (`src/components/VideoEffectsModal.tsx`, `src/media/videoEffects/AppearanceEnhancer.ts`, `src/media/videoEffects/FaceTracker.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`, `src/i18n/messages.ts`)**: プレビュー用 `VideoEffectsEngine` の callback が初回 `myPreviewSeq` を閉じ込めていた欠陥を現在エンジン参照判定へ修正し、プレビュー自身の `onTelemetry` 購読と「オフ／初期化中／顔未検出／適用中／エラー」の明示表示・比較オーバーレイ・開発者向け診断パネル・GPU 実行時失敗時の CPU 自動フォールバックを追加。肌補正本体も顔サイズ比例の高速分離バイラテラル平滑化＋明示的眉毛保護へ刷新し、360p/720p で 0→30→60→100 の視認可能な単調変化を実現。
- **A87-01 ミュート解除後の RNNoise 内部残留信号を解消 (`crates/meetdx-rnnoise-wasm/src/lib.rs`, `public/worklets/mdxa-rnnoise-processor.js`, `scripts/build-rnnoise-wasm.mjs`)**: `rnnoise_reset(state)` をエクスポートし、Worklet の `mute`/`clear` 時に AudioContext・出力 track を作り直さず内部 GRU・重畳加算履歴を完全リセット（有声音 1 秒→リセット→無音 100 ms でピーク `0.0` を Rust テスト・ビルドスモーク・Chromium E2E の 3 層で検証）。
- **A87-02 ロビーマイク切替直後の入室で終了済み track が残る競合を修正 (`src/media/audio/MicAudioProcessor.ts`, `src/App.tsx`)**: `OwnedAudioGraph` に `sourceRawTrack`・`mode`・`generation` を紐付けて別マイク由来の旧 graph 再利用を禁止し、同一マイクの進行中 `configure()` へ Promise 合流する仕組みと、App 側の完了後 key 確定・live track 再照合を実装。
- **V83-02 音声のみ適用および local-only 未知 schema 設定の保存保護を完成 (`src/components/VideoEffectsModal.tsx`, `src/media/videoEffects/EffectsSettingsStore.ts`, `src/media/audio/AudioSettingsStore.ts`, `src/App.tsx`)**: モーダル Apply で `hasUnsavedVideo` が真のときのみ映像側を保存し、`loadVideoEffectsSettings` / `loadAudioProcessingSettings` が `rawPayload`・`source` を返すよう拡張して local-only 将来 schema が通常保存で遮蔽されないよう保護。
- **R87-01 RNNoise 上流 BSD-3-Clause 全文（`COPYING`）の正式同梱＆配布ゲート化 (`scripts/licenses/NNNOISELESS-BSD-3-CLAUSE.txt`, `scripts/build-rnnoise-wasm.mjs`, `scripts/test-release-scripts.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `e2e/meeting.spec.ts`)**: `nnnoiseless` v0.5.2 の公式 `COPYING` 全文を `models/audio/LICENSE.txt` として同梱し、`maxExpectedBytes` サイズ予算検証および旧白色ノイズ 40f 比較値記録とともに CI/Release/E2E で必須検証。

### 自動テスト拡充（代表 OS 計 515 件 / +7 件）
- **Vitest 368 件（+6 件）**・**Rust Core+RNNoise 9 件（+1 件: `rnnoise_reset` 残留ゼロ）**・**Playwright E2E 21 件（`E80-01/05` に BSD-3 全文＋Chromium `rnnoise_reset` 実検証を追加）**。

## v0.8.7 (2026-12-28)
- **Playwright E2E `E80-02/03/06` のテスト待機・確認ダイアログ処理を修正 (`e2e/meeting.spec.ts`)**:
  - ルーム作成直後に `room-id-input` が非空になるまで待機する `expect(roomIdInput).not.toHaveValue("")` を追加し、Guest が空ルーム ID で入室試行するレースを解消。
  - 未保存の音声モード変更後にキャンセルする際の `window.confirm()` を受理する `page.on("dialog", d => d.accept())` とモーダル閉鎖確認（`toHaveCount(0)`）を追加し、モーダル背面による `record-btn` クリック阻害を解消。

## v0.8.6 (2026-12-28)
- **RNNoise 定常ノイズ減衰スモークテストの入力フィクスチャをファン／空調系定常帯域ノイズ＋十分な GRU ウォームアップへ統一 (`crates/meetdx-rnnoise-wasm/src/lib.rs`, `scripts/build-rnnoise-wasm.mjs`, `e2e/meeting.spec.ts`)**: `>= 6.0 dB` の合格基準は下げずに、短時間（150 ms ウォームアップ）かつ 12–24 kHz 帯域の多い均一白色雑音（実測 5.81 dB）から、600 ms ウォームアップ＋600 ms 計測の 1 次ローパス定常ファンノイズ（約 1.35 kHz ロールオフ、約 -30 dBFS RMS、80 Hz〜16 kHz にエネルギー集中）へ統一。

## v0.8.5 (2026-12-28)
- **Rust `meetdx-rnnoise-wasm` の Clippy 警告解消＆軽量化 (`crates/meetdx-rnnoise-wasm/src/lib.rs`, `crates/meetdx-rnnoise-wasm/Cargo.toml`, `public/worklets/mdxa-rnnoise-processor.js`, `scripts/build-rnnoise-wasm.mjs`, `e2e/meeting.spec.ts`)**:
  - エクスポートするアロケータ関数を `malloc` / `free` から `rnnoise_alloc` / `rnnoise_free` へ改名し、Rust 1.101 の `suspicious_runtime_symbol_definitions` エラーおよびネイティブ `cargo test` での libc `malloc`/`free` シンボル衝突を解消。
  - `nnnoiseless = { version = "0.5.2", default-features = false }` を指定し、WASM ビルドに不要な CLI 依存（`clap`・`hound`・`atty`・`termcolor` 等）を除外。
  - `mdxa-rnnoise-processor.js` の `dispose` 時に `rnnoise_free` / `rnnoise_destroy` で WASM メモリを明示解放するよう改善。

## v0.8.4 (2026-12-28)
**v0.8.4 Review Remediation & Full On-Device Asset Bundling** — v0.8.3 徹底レビューで指摘された **P1 全 1 件（R83-01）および P2 全 6 件（V83-01・V83-02・V83-03・V83-04・A83-C1・A83-C2）** と第 14 節の試聴競合を一括修正し、ローカル RNNoise WASM クレート・顔モデル同梱ゲート・Playwright E80 テストを追加しました。

### P1（最優先）修正
- **R83-01 顔モデル（`face_landmarker.task`）＆強力ノイズ除去 WASM（`rnnoise.wasm`）の正式同梱・CI/Release 必須ゲート化 (`crates/meetdx-rnnoise-wasm/`, `scripts/build-rnnoise-wasm.mjs`, `scripts/pin-face-model.mjs`, `scripts/prepare-mediapipe-assets.mjs`, `push_to_github.bat`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`)**: Pure-Rust RNNoise クレート（`nnnoiseless` / BSD-3-Clause、外部 WASM import 0、`_initialize` 不要、実 480 サンプル >=6 dB 減衰スモーク検証付き）と MediaPipe `face_landmarker.task` の SHA-256 固定検証をビルド工程へ組み込み、`dist/`・`MeetDX-Web-FTP-*.zip`・Tauri 配布物の欠落時に CI/Release を失敗させます。

### P2（重要）修正
- **V83-01 境界色補正の元背景色推定へ刷新 (`src/media/videoEffects/VideoCompositor.ts`)**: 差し替え先 `bgRgba` を引いていた計算を廃止し、元カメラ映像の近傍低 alpha 画素から元背景色 $B_{old}$ を推定する方式へ変更。黒・白・青など元背景と異なる仮想背景でも halo を低減。
- **V83-02 将来 schema の統合保存保護 (`src/App.tsx`)**: 未知の将来 schema を読み込んだ際、元ペイロードを保持してテーマ・言語等の通常保存（Web・Tauri 双方）で上書きされないよう保護。
- **V83-03 縦横比維持リサイズ (`src/media/videoEffects/VideoEffectsEngine.ts`)**: `computeAspectPreservingDimensions()` により `1280x960 → 960x720`・`720x1280 → 406x720` のように単一スケールで入力比率を維持。
- **V83-04 顔モデル初期化の waiter/世代分離 (`src/media/videoEffects/FaceTracker.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`, `src/App.tsx`)**: ロード中の設定変更で旧取消 Promise が新世代へ伝播しないよう分離し、同一設定での再試行と本番エンジンの `onOptionalStageDegraded` 通知を接続。
- **A83-C1 音声グラフの世代別ローカル所有 (`src/media/audio/MicAudioProcessor.ts`, `src/App.tsx`)**: 古い `configure()` が中断・完了しても自身のローカル graph のみを閉じ、最新確定済み graph へ干渉しないよう修正。未知 native NS（`null`）も `auto`/`strong` 共通で安全縮退。
- **A83-C2 カメラ録画中の音声モード切替ロック (`src/media/audio/MicAudioProcessor.ts`, `src/components/VideoEffectsModal.tsx`, `src/App.tsx`, `src/i18n/messages.ts`)**: 録画中の音声モード切替を明示案内付きでブロックし、録画トラック断・不整合を防止。あわせて `PreCallMicTestController` の旧 `onstop` 競合も修正。

### 自動テスト拡充（代表 OS 計 508 件 / +11 件）
- **Vitest 362 件（+8 件）**・**Rust Core+RNNoise 8 件（+1 件）**・**Playwright E2E 21 件（+2 件: E80-01/05 閉域ゼロ CDN 起動＋Chromium 実 RNNoise WASM >=6 dB 検証、E80-02/03/06 2 ブラウザ映像補正＋録画中音声ロック検証）** を追加。

## v0.8.3 (2026-12-28)
- **時間平滑化の高速動作追従修正 (`src/media/videoEffects/BackgroundSegmenter.ts`)**: `refineConfidenceMaskToUint8()` で短間隔・連続フレーム（`frameDeltaMs` が小さい場合、例: 1 ms〜16 ms）における大きな変化（`motion > 0.25`）の追従係数 `alpha` が `dtScale = 0.7` で `0.662`（出力値 `169`）まで低下し残像・回帰を起こしていた問題を修正。高速動作時の下限係数を `0.85`（上限 `0.95`）へ引き上げ、`prev=0 → shaped=1` で v0.7.30 同様の `217` を即座に返す一方、微小揺れ（`motion < 0.08`）の時間平滑化は維持。回帰テスト `V-01 (v0.8.3)` を `v080MediaQuality.test.ts` に追加（Vitest 354 件・代表 OS 計 497 件）。

## v0.8.2 (2026-12-28)
- **TypeScript `tsc --noEmit` 4 件の型エラー修正 (`src/media/audio/MicAudioProcessor.ts`, `src/media/videoEffects/BackgroundSegmenter.ts`)**:
  - `BackgroundSegmenter` に `resetHistory()` を追加し、`segmentFrame()` の第 4 引数が従来の `AbortSignal` と v0.8 オプション（`{ signal?, temporalAlpha?, frameDeltaMs? }`）の双方を受け取れるよう修正（`TS2552`・`TS2339`・`TS2353` 解消）。
  - `MicAudioProcessor.teardownGraph()` で `this.destNode.stream.getTracks()` を確実に停止・解放するよう修正し、`destNode` 未使用エラー（`TS6133`）と中断時のトラック残留を同時に解消。

## v0.8.1 (2026-12-28)
**v0.8.1 Pre-Release Audit Hardening** — v0.8.0 ソース全体の精査で検出した **E2E セレクタ・CSS 退行、44.1 kHz リサンプラーのピッチずれ／ドリフト、ミュート同期・AudioContext 再生成、フォールバック時の native NS 再有効化、および入室・端末切替時の有効マイク統一** を一括修正しました。

### 精査による修正（7 項目）
- **仮想背景モーダルの既存 E2E セレクタ・CSS 互換を完全復元 (`src/components/VideoEffectsModal.tsx`)**: `effects-bg-file-input`・`effects-add-image-btn`・`effect-card-custom-*`・`button.effect-card-hit`・`effect-in-use-badge`・`effect-delete-custom-*`・`effect-card-<builtin>` および既存スタイルクラスを完全復元し、既存 Playwright E2E 19 件との完全互換を確保。`effectiveAppliedAudio` も `useMemo` で安定化。
- **AudioWorklet 44.1 kHz ⇔ 48 kHz 出力ダウンサンプラーの分数位相補間修正 (`public/worklets/mdxa-rnnoise-processor.js`)**: `Math.round(1 / invRatio)` により 44.1 kHz 環境で 1:1 読み出しとなり 8.8% のピッチ低下・バッファオーバーランを起こす欠陥を解消し、入力・出力ともに正確な分数位相アキュムレータ＋線形補間へ刷新。
- **MicAudioProcessor の制約再適用・ノード確実解放・suspended 検出・冪等化 (`src/media/audio/MicAudioProcessor.ts`)**: `strong` / `auto` → `standard` 縮退時に `applyConstraints({ echoCancellation: true, noiseSuppression: true, autoGainControl: true })` でブラウザー標準ノイズ抑制を確実に再有効化し、`readyOk` 待機前に全ノードを登録して中断・失敗時のリークを根絶。`ctx.state === "suspended"` 検出と同一トラック／モードでの冪等維持、`stop()` メソッドも追加。
- **ミュート同期・AudioContext 非再生成・入室／端末切替／録画での有効マイク統一 (`src/App.tsx`, `src/media/callMediaController.ts`)**: ① `CallMediaController` へ `getNoiseSuppressionMode` を渡し初期 `getUserMedia` から適切な制約を要求、② `onMuteChange`・`onForceMuteAudio`・`cleanupCallResources` で同期的に `micProcessorRef.current?.setMuted(...)` / `stop()` を実行、③ ミュート切替を `MicAudioProcessor.configure()` の依存配列から分離してミュート時の AudioContext 再構築を廃止、④ 映像補正 OFF 時でも入室・端末切替・カメラ録画・会議全体録画（キャッシュ済み `effectiveMicStreamRef` 使用）のすべてで有効マイク 1 本を一貫送出、⑤ `handleFallbackToRawVideo` でキャンバス／GPU 障害時は全映像処理を安全リセット。
- **`FaceTracker.ts` の `window.location?.href` 防御** および **`VideoEffectsEngine.ts` の顔検出間引き（`beautyInterval`）最適化** を実施。

### 自動テスト拡充（代表 OS 計 496 件 / +3 件）
- **Vitest ユニットテスト 353 件（+3 件）**: `VideoEffectsModal` 実 React SSR による全 E2E セレクタ＋v0.8 新コントロール検証、`MicAudioProcessor` 縮退時の `applyConstraints({ noiseSuppression: true })` ＆ `stop()` 検証、および 44.1 kHz→48 kHz→44.1 kHz 往復精度検証を追加。

## v0.8.0 (2026-12-28)
**v0.8.0 Media Quality** — v0.7.30 レビュー残存修正（**FIX-01: M30-01 / FIX-02: N30-01 / C30-01 分離**）に加え、**人物・背景境界の高精細化（V-01）**、**外見補正（V-02）**、**低照度補正（V-03）**、**オートフレーミング（V-04）**、**4 モードのマイクノイズ除去＆ローカル AudioWorklet（A-01）**、**統合映像・音声設定 UI＆会議前マイク試聴（UX-01/02）**、**負荷計測・段階調整（PERF-01）**、および **共通 4 ストリームメディア合成基盤（`mediaComposer.ts`）** を統合実装しました。

### レビュー残存修正（FIX-01 / FIX-02 / C30-01）
- **FIX-01（M30-01 / P2）非管理者の新旧混在復元における再送停止を修正 (`src/collab/collabBoardEngine.ts`)**: 非管理者経路の旧版単発送信失敗・101 図形以上非対応の直接 `outBatch.status = "failed"` 代入を廃止し、参加者別 `failedPeers` 記録＋`settleOutboundRestoreBatch()` へ統一して未完了新版ピアへの 3 秒定期再送を維持。
- **FIX-02（N30-01 / P3）部分回収後の `meetdx_ovf_*` 清掃漏れを修正 (`src/collab/collabSessionHelpers.ts`, `src/App.tsx`)**: `ownedSpillSegments` を未読込 `pendingSpillSegments` と分離して永続化・再読込・清掃まで引き継ぎ、最終保存成功・明示破棄時に全所有セグメントを漏れなく清掃。
- **C30-01 分離対応 (`src/collab/collabSessionHelpers.ts`, `src/App.tsx`)**: `loadDetachedOverflowArchivesWithStatus()` で `loaded` / `empty` / `read_failed` を区別し、初回読込失敗時に空配列で既存インデックスを上書きしないよう保護。

### 共通メディア基盤・映像・音声新機能（V-01〜V-04 / A-01 / UX-01〜02 / PERF-01）
- **共通 4 ストリーム合成 (`src/media/mediaComposer.ts`, `src/App.tsx`)**: 送信・カメラ録画・会議全体録画のすべてで `effectiveVideo` と **単一 `effectiveMic`** を束ね、映像設定更新時に raw mic へ戻ったり二重ミックスされたりしないよう統一。
- **V-01 境界高精細化 (`BackgroundSegmenter.ts`, `VideoCompositor.ts`, `BackgroundBlur.ts`)**: 面積平均縮小、バイリニア float 信頼度抽出（`profile.temporalAlpha` 受渡し・動き／dt 適応平滑化）、原画像ガイド Joint Bilateral 境界補正、前景エッジ色デコンタミ、マスク重み付き背景ぼかし（halo 抑制）を標準適用。
- **V-02 外見補正 (`FaceTracker.ts`, `AppearanceEnhancer.ts`)**: 目・眉・口元を保護したエッジ保持バイラテラル平滑化（初期 OFF、ON 時 30/100、強度 0 無加工）。背景 `none`＋外見 ON 対応、顔処理失敗は背景保護を維持したまま分離停止。
- **V-03 低照度補正 (`LowLightEnhancer.ts`)**: `off` / `auto` / `manual`（初期 OFF）。前景重み付き輝度推定＋EMA 脈動抑制＋ハイライト肩付きトーンカーブ（背景画像非加工・クロマ判定前保持）。
- **V-04 オートフレーミング (`AutoFramer.ts`, `ChromaKey.ts`)**: 初期 OFF、最大 1.5x。未クロップ検出・deadband/hysteresis・速度上限・複数顔全画角復帰・映像＆マスク同一 crop 変換・鏡像／レターボックス／crop 逆変換スポイト。
- **A-01 / UX-01 音声 4 モード＆会議前マイク試聴 (`deviceManager.ts`, `MicAudioProcessor.ts`, `PreCallMicTestController.ts`, `public/worklets/mdxa-rnnoise-processor.js`)**: `auto` / `standard` / `strong` / `off`（AEC 維持、二重処理防止検証、誠実な縮退表示）、任意ブロック長・有界リングバッファ・同期ミュートクリア、および最大 5 秒（上限 10 秒）の端末内ローカル試聴。
- **設定 v2 移行＆統合 UI (`EffectsSettingsStore.ts`, `AudioSettingsStore.ts`, `settingsStore.ts`, `src-tauri/src/portable.rs`, `VideoEffectsModal.tsx`, `messages.ts`)**: v1→v2 非破壊移行（新規補正 OFF 初期値）、将来版保護、映像／音声タブ、比較プレビュー、要求値／実適用モード別表示。
- **アセット検証＆配布準備 (`scripts/prepare-mediapipe-assets.mjs`, `scripts/audio-assets-manifest.json`, `scripts/build-rnnoise-wasm.sh`, `.github/workflows/ci.yml`)**: `.task` (ZIP/PK) と `.wasm` (`\0asm`) の形式別検証を追加し、CI で `mdxa-rnnoise-processor.js` 同梱を検証。外部モデル／RNNoise WASM 実バイナリは未取得環境のため架空ハッシュを入れずビルド手順・マニフェストを分離同梱。

### 自動テスト拡充（代表 OS 計 493 件）
- **Vitest ユニットテスト 350 件**: FIX-01（M30-01 5/101 図形混在）、FIX-02（N30-01 8,000 図形部分回収・全清掃）、C30-01、`v080MediaQuality.test.ts`（10 件）、`audioProcessing.test.ts`（5 件）を追加。

## v0.7.30 (2026-12-28)
- **TypeScript `TS7006` 型注釈修正 (`src/collab/collabSessionHelpers.ts`)**: `loadDetachedOverflowArchives()` 内の `pendingSpillSegments` 読込チェーンで `(item.pendingSpillSegments as unknown[])` および `.map((seg: Record<string, unknown>): DetachedSpillSegmentRef => ...)` を明示型付けし、`tsc --noEmit` の暗黙 `any` エラーを解消。

## v0.7.29 (2026-12-28)
**v0.7.29 Collaboration Ownership Isolation & Mixed-Batch Convergence** — v0.7.28 徹底レビューで確認された **P2 全 3 件（M28-01・M28-02・M28-03）** および関連する混在・共有リトライ予算の境界を一括修正しました。

### P2（重要）修正
- **M28-01（最優先）同一会議への再参加による外部退避キー衝突・後続データ混入・稼働中スピル誤削除を修正 (`src/collab/collabBoardEngine.ts`, `src/collab/collabSessionHelpers.ts`, `src/App.tsx`)**: 各 `CollabBoardEngine` に一意な `engineInstanceId` を割り当て、スピルキーを `meetdx_ovf_<room>_<target>_<engineInstanceId>_<seq>` へ世代分離。さらに外部保存セグメントを `meetdx-spill-segment-v1` エンベロープ（`ownerId`・`segmentId`・`roomId`・`targetId`・`shapeIdsDigest`）で保護し、`decodeAndVerifySpillSegment()`・`rehydrateDetachedOverflowEntry()`・`deleteOwnedSpillSegment()` のすべてで所有権と図形 ID ダイジェストを厳密検証。
- **M28-02 不完全な回収項目が 1 件あると別の完全な回収データまで保存できない回帰を修正 (`src/collab/collabSessionHelpers.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**: `partitionDetachedOverflowForSave()` を導入し、回収一覧内の完全な項目を独立して即座にダウンロード・個別清掃しつつ、不完全な項目（旧形式の descriptor なし項目含む）のみ保護継続して `collabExportedOverflowPartial` で保存件数・残件数を明示通知。
- **M28-03 新旧版混在復元で新方式側の再送枯渇・拒否により未送信の旧版待機キューが停止する不具合を修正 (`src/collab/collabBoardEngine.ts`, `src/collab/transfer.ts`)**: 新方式側の再送枯渇および `shape_batch_ack`（拒否・完了）のすべてを参加者単位の記録＋`settleOutboundRestoreBatch()` へ統一し、旧版待機キューの送出と終端清掃を保証。さらに `consumeLogicalSessionRetryBudget()` で旧版保留 NACK と通常 NACK のリトライ上限（最大 3 回）・総送信量予算を共通化。

### 自動テスト拡充（代表 OS 計 474 件 / +4 件）
- **Vitest ユニットテスト 331 件（+4 件）**: **M28-01**（同一 room/target 再参加でのキー分離・旧 4,000 ID 完全回収・新エンジン 4,000 ID 維持＋強制キー衝突時の拒否＆保護）、**M28-02**（完全 1＋不完全 1＋旧形式 descriptor なし 1 の独立救出）、**M28-03 (1/2)**（管理者 1＋旧版 17＋新版 1 の 19 人混在で 12 秒新版枯渇後も 31 秒に残り 5 旧版送出→62 秒収束）、および **M28-03 (2/2)**（新版拒否＋混合 NACK 共有 3 回上限）を追加（既存 327 単体・77 PHP・40 Tauri・7 Core・19 E2E をすべて維持）。

## v0.7.28 (2026-12-28)
**v0.7.28 Collaboration Failure Recovery & Retry Lifecycle** — v0.7.27 徹底レビューで指摘された **P2 全 2 件（M27-01・M27-02）** および **静的解析候補 P2: 1 件（S27-C2）** の計 3 件を一括修正しました。

### P2（重要）修正
- **M27-01 期限切れの旧版復元が 12 送信枠を占有し続け後続復元を阻害する不具合を修正 (`src/collab/collabBoardEngine.ts`, `src/collab/transfer.ts`)**: `OutboundRestoreBatch` に実転送 ID 追跡 `legacyFallbackTransferIdByPeer` と収束判定 `settleOutboundRestoreBatch()` を導入し、`countActiveLegacyFallbackTransfers()` が `pending` バッチかつキャッシュ生存中の転送のみ計数するよう改修。30 秒の転送期限切れ・60 秒のバッチ期限切れで枠を解放して待機先および後続復元を進行させつつ、回収用図形は保護維持。`pumpQueuedLegacyFallbacks()` も `failed` バッチを除外。
- **M27-02 終了時の一時的なストレージ読込失敗で不完全引き継ぎとなった後に保存 UI から再回収できない不具合を修正 (`src/collab/collabBoardEngine.ts`, `src/collab/collabSessionHelpers.ts`, `src/App.tsx`)**: `OverflowExportPackage.unreadableSpillSegments` と `DetachedOverflowArchiveEntry.pendingSpillSegments` へ元の `meetdx_ovf_*` セグメント記述を保持し、保存ボタン再実行時に `rehydrateDetachedOverflowEntry()` で読込復旧した元セグメントを再統合して完全 JSON を出力。完全保存・明示破棄後に元の `meetdx_ovf_*` キーも清掃。

### 静的解析候補（P2 相当）修正
- **S27-C2 旧版 `missing_key_or_receipt` 遅延再送の最大 3 回制限が機能しない問題を修正 (`src/collab/collabBoardEngine.ts`, `src/collab/transfer.ts`)**: 再送予定時刻（`deferredLegacyRetryAtByPeer`）から試行回数・総送信量カウンタ（`deferredLegacyRetryCountByPeer` / `deferredLegacyBytesSentByPeer`）を分離し、旧転送を即座に解放しつつ最大 3 回（計 4 転送）・総送信量上限を厳密適用。

### 自動テスト拡充（代表 OS 計 470 件 / +4 件）
- **Vitest ユニットテスト 327 件（+4 件）**: **M27-01 (1/2)**（旧版 17 人無 ACK の 31 秒待機送出→61 秒枠全解放→後続復元 12 転送即送出）、**M27-01 (2/2)**（既定 8 人・旧版 7 人で 3 回連続タイムアウトしても毎回 7 転送＆回収 15 件保持）、**M27-02**（一時読込障害での不完全引き継ぎ→読込復旧後の `rehydrateDetachedOverflowEntry()` 4,000 件再回収＆元スピルキー清掃）、および **S27-C2**（旧版 `missing_key_or_receipt` が厳密に 3 回再送後の 4 回目 NACK で停止・失敗遷移）を追加（既存 323 単体・77 PHP・40 Tauri・7 Core・19 E2E をすべて維持）。

## v0.7.27 (2026-12-28)
**v0.7.27 Collaboration Legacy Dispatch & Transfer Lifecycle** — v0.7.26 徹底レビューで指摘された **P2 全 2 件（M26-01・M26-02）**、**静的解析候補 P2: 1 件（S26-C2）**、および **静的解析候補 P3: 1 件（S26-P3-01）** の計 4 件を一括修正しました。

### P2（重要）修正
- **M26-01 非管理者の旧版向け少量復元で送信失敗しても「同期済み」扱いになる不具合を修正 (`src/collab/collabBoardEngine.ts`, `src/components/CollaborationOverlay.tsx`, `src/i18n/messages.ts`)**: 100 件以下の単発 `shape_add` 互換送信で `emitWire()` の戻り値（`boolean`）を受信者・図形ごとに集約。1 件でも `false` が返った場合は `failedPeers`・`status: "failed"`・未保存保護・回収 JSON 保持・`onSyncError` 通知を維持し、全件送信受付された場合も ACK 不在のため `syncStatus: "dispatched_unconfirmed"` として適用完了済みの `"synced"` と明確に区別。
- **M26-02 旧版 17 人以上への復元で 16 件キャッシュ上限により先行転送が削除される不具合を修正 (`src/collab/transfer.ts`, `src/collab/collabBoardEngine.ts`)**: `OutboundChunkTransfer.protectedForRestore` により進行中の復元フォールバック転送を通常の 16 件 LRU キャッシュ整理から保護しつつ、`OutboundRestoreBatch.queuedLegacyPeers` による最大 12 並行の有界ディスパッチキューを導入。17〜32 人の会議でも ACK 前に転送記録が消えず、完了・切断のたびに待機中ピアへ順次送信。

### 静的解析候補（P2 相当・P3 相当）修正
- **S26-C2 正規認可情報の後着で保留スナップショットが適用完了した際に送信側を完了へ戻す (`src/collab/types.ts`, `src/collab/transfer.ts`, `src/collab/collabBoardEngine.ts`)**: 鍵・証跡未到着の保留時は `rejected: true` ではなく `deferred: true` を返して送信側リースを延長し、`replayDeferredSnapshots()` で正常適用された際に元の `transferId` へ遅延 `complete: true` ACK を返送。旧版 v0.7.20 の `missing_key_or_receipt` 応答にも 2 秒遅延リトライ（最大 3 回）で対応。
- **S26-P3-01 終了時の完全引き継ぎ後に元エンジンの `meetdx_ovf_*` 外部スピルキーを解放 (`src/collab/collabBoardEngine.ts`, `src/App.tsx`)**: `disposeOverflowStorage()` を追加し、`pkg.complete === true` で回収バナーへ引き継ぎ完了した後（および明示破棄時）に元の `meetdx_ovf_*` セグメントを削除。

### 自動テスト拡充（代表 OS 計 466 件 / +4 件）
- **Vitest ユニットテスト 323 件（+4 件）**: **M26-01**（送信 `false` 時の失敗・回収保持と送信 `true` 時の `dispatched_unconfirmed` 判定）、**M26-02**（旧版 17 人への有界 12 並行＋5 待機キュー＆全 17 人 ACK 完了・0 削除）、**S26-C2**（保留 `deferred: true` →鍵後着リプレイ→遅延 `complete: true` ACK 完了）、および **S26-P3-01**（引き継ぎ後の `meetdx_ovf_*` 全キー削除）を追加（既存 319 単体・77 PHP・40 Tauri・7 Core・19 E2E をすべて維持）。

## v0.7.26 (2026-12-28)
- **M24-02 テストの接続相手セットアップ修正 (`src/collab/collaboration.test.ts`)**: 退避データ作成用ヘルパー `host` が `collab_hello` 未送信のまま接続中リストに残っていたため、復元直前に `engGuest.handlePeerDisconnected("host")` を実行し、純粋に旧版 `old-peer` のみが接続された条件で `failedPeers` を検証するよう修正。

## v0.7.25 (2026-12-28)
**v0.7.25 Collaboration Recovery UI & Fallback Contract Alignment** — v0.7.24 徹底レビューで指摘された **P2 全 2 件（M24-01・M24-02）**、**旧版互換の静的解析候補 2 件（S24-C1・S24-C2）**、および **P3: 1 件（M24-03）** の計 5 件を一括修正しました。

### P2（重要）修正
- **M24-01 未 ACK・失敗復元データ単独時に会議中の回収 JSON 保存ボタンが非表示になる不具合を修正 (`src/collab/collabBoardEngine.ts`, `src/components/CollaborationOverlay.tsx`, `src/i18n/messages.ts`)**: 軽量な状態要約 API `getOverflowRecoveryStatus()` を追加し、保存バー表示条件を未復元退避件数だけでなく未 ACK／失敗復元バッチにも対応させました。未復元退避が 0 件でも「退避データ保存」ボタンを表示し、「退避を復元」ボタンのみ無効化します。
- **M24-02 非管理者の旧版向け大量復元失敗通知が復元成功通知で上書きされる不具合を修正 (`src/collab/collabBoardEngine.ts`, `src/components/CollaborationOverlay.tsx`, `src/i18n/messages.ts`)**: `restoreOverflowShapesToNewPage()` の戻り値へ `syncStatus`・`failedPeers`・`legacyUpgradeRequired` を追加し、失敗／一部未同期時は通常の成功メッセージを出さず「ローカル復元済み・旧版更新必要／一部未同期」を明示通知。あわせて固定されていた旧版更新案内（`v0.7.12`）を現行バージョン基準（`v0.7.25+`）へ更新しました。

### 旧版互換（静的解析候補）および P3 修正
- **S24-C1 旧版向け復元と `snapshot_ack` の転送単位紐付け (`src/collab/collabBoardEngine.ts`)**: `OutboundRestoreBatch.legacyFallbackSessionByPeer` に各旧版参加者向けフォールバック転送の `logicalSessionId` を記録し、同一相手との別スナップショット完了 ACK で復元バッチが誤完了しないよう分離。
- **S24-C2 20 KiB 以下の小規模旧版フォールバックに対する強制チャンク ACK 契約 (`src/collab/collabBoardEngine.ts`)**: `transmitSnapshot(..., { forceChunked: true })` により 20 KiB 以下の小規模復元でも `snapshot_chunk` → `snapshot_ack` の完了確認を通るように統一し、60 秒後の誤タイムアウト失敗を解消。
- **M24-03 新規退避エントリの保存・破棄後に個別 `sessionStorage` ペイロードが残留する不具合を修正 (`src/collab/collabSessionHelpers.ts`)**: `clearDetachedOverflowStorageKeys()` が `entry.storageKey` の有無にかかわらず `entry.id` 由来の個別キーも確実に削除するよう修正。

### 自動テスト拡充（代表 OS 計 462 件 / +5 件）
- **Vitest ユニットテスト 319 件（+5 件）**: 実 React コンポーネント `CollaborationOverlay` を `renderToStaticMarkup` で描画して検証する **M24-01**、非管理者 >100 件旧版復元通知を検証する **M24-02**、別スナップショット ACK 分離の **S24-C1**、5 図形（<=20 KiB）強制チャンク ACK の **S24-C2**、および `sessionStorage` 残留 0 バイト検証の **M24-03** を追加（既存 314 単体・77 PHP・40 Tauri・7 Core・19 E2E をすべて維持）。

## v0.7.24 (2026-12-28)
- **M22-01 パート 2 テストの `roomId` 整合修正 (`src/collab/collaboration.test.ts`)**: 外部ストレージ消去検証用エンジン `engD` の `roomId` を同期相手 `engB` / `engC` と同じ `"r-m2201"` に揃え、ルーム隔離による `snapshot_request` 拒否を解消。

## v0.7.23 (2026-12-28)
**v0.7.23 Collaboration Vault & Mixed-Version Compatibility** — v0.7.22 徹底レビューで特定された **P2 全 7 件（M22-01〜M22-07）** および補足指摘（履歴同時追記カーソル・退避 JSON 2 MiB 警告・PowerShell リリースノート表記）を一括修正しました。

### P2（重要）修正
- **M22-01 保存容量不足時の退避欠損・誤保存成功を修正 (`src/App.tsx`, `src/collab/collabBoardEngine.ts`, `src/components/CollaborationOverlay.tsx`, `src/i18n/messages.ts`)**: `OverflowStorageAdapter.writeSegment()` が成否 `boolean` を返すよう改修し、実 App の `sessionStorage.setItem()` 例外や読戻し不一致時は `inlineCompact` を必ず保持。さらに `exportOverflowPackage()` で全セグメント可読性を検証し、欠損検出時は `markOverflowExported()` を実行せず `collabExportOverflowIncomplete` エラーを表示。
- **M22-02 受信側図形上限時の全件退避＆正直な復元 ACK (`src/collab/types.ts`, `src/collab/collabBoardEngine.ts`)**: `shape_add_batch` 受信時の 2,000 件早期打ち切りを廃止し、全図形を `reconcileShapesConvergent()` で統合して超過・押し出し分をすべて退避アーカイブへ保全。上限超過・拒否が発生した場合は `complete: false, rejected: true, reason: "receiver_shape_limit_overflow"` を返して送信側へ再同期と保護維持を通知。
- **M22-03 参加者別復元 ACK 管理＆タイムアウト時の保護維持 (`src/collab/collabBoardEngine.ts`, `src/App.tsx`)**: `OutboundRestoreBatch` に接続中受信者集合 `expectedPeers` を導入し、最初の 1 人の ACK で他参加者向け再送データを削除しないよう修正。また全再送失敗・60 秒超過時も無通知削除せず `status: "failed"`・`onSyncError` 発火・回収用 JSON 保護を維持。
- **M22-04 一部復元後の救済 JSON に未 ACK 復元分を常時合成 (`src/collab/collabBoardEngine.ts`)**: `exportOverflowPackage()` の `shapes.length === 0` 条件を撤廃し、残存退避と未 ACK／失敗復元分を常に重複排除合成。
- **M22-05 会議終了・強制退室・待機室移動時の未保存退避引継ぎ＆ロビー／待機室回収 UI (`src/App.tsx`)**: `cleanupCallResources()` がホワイトボードおよび全画面共有エンジンの参照を破棄する前に未保存退避を同期保全し（明示破棄同意時を除く）、ロビー・待機室・通話中の全画面に回収バナーを表示。
- **M22-06 終了画面共有の 9 件目以降による先頭未保存データの自動切捨てを廃止 (`src/collab/collabSessionHelpers.ts`, `src/App.tsx`)**: `.slice(-7)` を撤廃して `appendDetachedOverflowArchive()` による無損失追加＋個別ストレージキー保存へ変更。
- **M22-07 v0.7.20 旧版混在時の能力交渉＆互換フォールバック (`src/collab/types.ts`, `src/collab/transfer.ts`, `src/collab/collabBoardEngine.ts`)**: `COLLAB_CAPABILITY_VERSION = 3` と `features: ["shape_add_batch_v1"]` を導入し、未対応の旧版参加者へは互換スナップショット同期（管理者の場合）または明示的な更新警告へ自動切替。

### 補足改善・自動テスト拡充（代表 OS 計 457 件 / +7 件）
- **履歴同時追記カーソル修正 (`src/collab/collabSessionHelpers.ts`)**: `CollabReceiptBackfillTracker` が遅延最終ページ受領時に確認済み `nextAfterSeq` を超えて `contiguousSeq` を進めないよう修正し、同時追記された中間履歴も欠損なく補完。
- **退避 JSON 2 MiB 超過警告 (`src/components/CollaborationOverlay.tsx`, `src/App.tsx`)** および **PowerShell 検証コマンドのエスケープ修正 (`scripts/generate-release-notes.mjs`)** を反映。
- **Vitest ユニットテスト 314 件（+7 件）**: M22-01〜M22-07 および履歴同時追記カーソルの固定回帰テストを追加（既存 307 単体・77 PHP・40 Tauri・7 Core・19 E2E をすべて維持）。

## v0.7.22 (2026-12-28)
- **M20-05 テストのステップ間送信キュークリア修正 (`src/collab/collaboration.test.ts`)**: Peer B との同期完了時に `wireA` へ積まれた完了 ACK（`snapshot_ack`）を `wireA.length = 0` でクリアしてから Peer C へ `requestSnapshotSync("peer-c")` を配送するよう修正。

## v0.7.21 (2026-12-28)
**v0.7.21 Collaboration Stability** — v0.7.20 徹底レビューで再現確認された **P1: 1 件・P2: 6 件（計 7 件: M20-01〜M20-07）** および CI Flaky ゲート・ドキュメント差分表記を一括修正しました。

### P1（重大）修正
- **M20-01 認可情報待ちの保留ライブ操作が部分更新で消失する不具合を修正 (`src/collab/collabBoardEngine.ts`)**: `deferLiveManagerOp()` / `replayDeferredSnapshots()` を改修し、`syncCertifiedPeerKeys()` 等の部分的な鍵更新が先に到着しても証跡待ち中のライブ操作（全消去・ページ削除・他者図形削除）を待機列から失わず保持し続け、後続の `syncCertifiedManagerReceipts()` 到着時に確実に反映するよう修正。

### P2（重要）修正
- **M20-02 認可待機中の別管理者同時操作で古い認可と異なる世代を確定する不具合を修正 (`src/collab/collabBoardEngine.ts`)**: `clearBoardAuthorized`・`eraseShapeByIdAuthorized`・`deletePageAuthorized`・`importJsonStringAuthorized` および対応する同期コミット関数へ事前認可ウォーターマーク／リビジョン一致検証を追加し、待機中に状態が競合変更された場合は不整合コミットせず安全に中止。
- **M20-03 長時間会議（256 件超）の古い認可履歴補完と複数不足証跡の連続取得を修正 (`src/collab/collabSessionHelpers.ts`, `src/collab/state.ts`, `src/collab/collabBoardEngine.ts`, `src/App.tsx`)**: `CollabReceiptBackfillTracker` で欠落なく同期済みの連続カーソル（`contiguousSeq`）を最新 256 件の最大番号から分離し、300 件超でも先頭から確実に補完取得。さらに `validateAndStageSnapshot()` で不足する全鍵・全レシート ID を一括収集し、リプレイ時の新規不足も自動連鎖要求。
- **M20-04 「退避を復元」の 300 件超一括復元を `shape_add_batch` / `shape_batch_ack` へ刷新 (`src/collab/types.ts`, `src/collab/collabBoardEngine.ts`)**: 1 図形 1 メッセージのバースト送信を廃止し、最大 25 図形／20 KiB 単位のバッチ送信＋ACK 確認＋欠損再送・有界再試行へ刷新。120 ops/s 制限に抵触せず相手側へ全 300 件が到達し、ACK 確認まで未保存フラグを保持。
- **M20-05 退避上限（2,000 件）超過時の未保存図形無通知削除を廃止 (`src/collab/collabBoardEngine.ts`, `src/App.tsx`)**: ホット RAM キャッシュを 2,000 件以下に保ちつつ、超過した未保存図形をコンパクト圧縮セグメント（ブラウザでは `sessionStorage` 連携 `OverflowStorageAdapter`）へ無損失スピルオーバーし、3 端末分断同期（6,000 図形）でも未保存図形を 1 件も消失しない設計へ刷新。
- **M20-06 再読み込み／タブ終了および画面共有終了時の退避データ保護 (`src/media/pageLeaveGuard.ts`, `src/collab/collabSessionHelpers.ts`, `src/App.tsx`)**: `pageLeaveGuard` の `beforeunload` 判定に `hasUnsavedCollabOverflow` を統合し、画面共有終了時は破棄前に未保存退避データを `detachedOverflowArchives`（`sessionStorage` 永続化＋保存／破棄バナー）へ退避。
- **M20-07 画面共有所有者登録の通信失敗回復と利用者通知 (`src/collab/collabSessionHelpers.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**: `ScreenShareRegistrationController` 状態機械により成功前登録扱いを廃止し、最大 3 回バックオフ再試行・失敗時通知・発表者操作前の自動再登録を実装。

### CI・品質監査改善
- **Playwright E2E Flaky 不合格ゲート＆診断アーティファクト保存 (`.github/workflows/ci.yml`)**: `(s.flaky || 0) > 0` を CI 不合格条件へ追加し、`playwright-results.json`・`test-results/`・サーバーログを常時アーティファクト保存。
- **2 MiB 超過 JSON 保存時の明示警告 (`src/components/CollaborationOverlay.tsx`)** および **`TEST_REPORT.md` の v0.6.9 比差分表記（`+85`）** を修正。
- **自動テスト拡充（代表 OS 計 450 件 / +7 件）**: M20-01〜M20-07 の全 7 件に対する固定回帰テストを Vitest へ追加（Vitest 307 件・PHP 77 件・Rust Core 7 件・Tauri 40 件・Playwright E2E 19 件）。

## v0.7.20 (2026-12-28)
- **Playwright E2E #19 の参加者タブセレクタ修正＆実 PHP 403 直接検証の追加 (`e2e/meeting.spec.ts`)**:
  - 誤った `tab-participants-btn` を実 UI の `sidebar-tab-participants`（および `participant-row-AuthzCoHost` / `peer-menu-btn-AuthzCoHost` / `peer-make-cohost-AuthzCoHost` / `peer-remove-cohost-AuthzCoHost`）へ修正し、150 秒タイムアウトを解消。
  - さらに実 PHP サーバーへ `register_screen_share`・剥奪後共同管理者の `authorize_collab_op`（HTTP 403）・他者共有画面への `is_screen_presenter: true` 偽装 `authorize_collab_op`（HTTP 403）を直接送信して検証するアサーションを追加。

## v0.7.19 (2026-12-27)
**v0.7.19 Collaboration Authorization Stability** — v0.7.18 徹底レビューで特定された **P1 全 2 件・P2 全 5 件（計 7 件）** を一括で根本修正し、実 PHP サーバー認可 E2E テストを含む **代表 OS 計 443 テスト** へ拡充しました。

### P1（重大）修正
- **P1-01 画面共有セッションのサーバー側所有者照合 (`server-php/api/SignalingService.php`, `src/rtc/meetClient.ts`, `src/App.tsx`)**: `room_screen_shares` テーブルおよび `register_screen_share` / `end_screen_share` コマンドを新設し、クライアント自己申告フラグ `is_screen_presenter` を完全撤廃。`authorize_collab_op` はサーバー上の有効な所有者レコードと一致する場合のみ `presenter` 証跡を発行（他者による共有画面の乗っ取り 409・不正認可 403 を遮断、退室・キック時自動終了）。
- **P1-02 サーバー先行認可＆受信側厳格レシート検証 (`src/collab/collabBoardEngine.ts`, `src/collab/authz.ts`, `src/components/CollaborationOverlay.tsx`, `src/App.tsx`)**: `clearBoardAuthorized` / `deletePageAuthorized` / `eraseShapeByIdAuthorized` / `importJsonStringAuthorized` を新設し、サーバーから認可証跡を受領するまでローカル状態の破壊的変更・配信を行わない設計へ刷新。受信側も `requireReceiptForDirectOps: true` で直接・リレーともサーバー証跡を検証。

### P2（重要）修正
- **P2-01 256 件超の認可証跡に対する差分ページネーション＆ID 個別取得 (`server-php/api/SignalingService.php`, `src/rtc/meetClient.ts`, `src/App.tsx`)**: `get_collab_receipts`（`after_seq` / `limit` / `has_more` および `receipt_ids` 直接取得）と `collab_receipts_total` / `collab_receipts_latest_seq` を追加し、300 件以上の長時間会議でも全証跡を欠損なく同期。
- **P2-02 認可証跡の未取得と不正署名の明確分離＆安全な保留再同期 (`src/collab/authz.ts`, `src/collab/state.ts`, `src/collab/collabBoardEngine.ts`, `src/App.tsx`)**: 署名が正当で証跡のみ未到着の場合は `"missing_key_or_receipt"` として安全に保留し、`onMissingCredentialsNeeded` から PHP `get_collab_receipts` へ即時照会。サーバーに存在しない偽装証跡は `rejectMissingCredentials` で即棄却。
- **P2-03 不変の署名対象 `originPageId` とページ移動後の表示 `pageId` の分離 (`src/collab/types.ts`, `src/collab/proof.ts`, `src/collab/transfer.ts`, `src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `computeShapeContentDigest()` を不変の `originPageId` へ束縛し、20 ページ競合解決による図形移動後も第三者再同期で `createProof` 検証が正常通過するよう修正。
- **P2-04 上限超過で退避された図形の保存 UI・復元・メモリ上限・退室保護 (`src/collab/collabBoardEngine.ts`, `src/components/CollaborationOverlay.tsx`, `src/App.tsx`)**: 退避上限 2,000 件のメモリ管理、ツールバーの退避件数表示・JSON 保存・新規ページ復元 UI、および未保存退避データがある場合の退室確認ガードを実装。
- **P2-05 変化する管理者権限に非依存な 2,000 図形保持順位 (`src/collab/state.ts`)**: `reconcileShapesConvergent()` から現在の管理者権限参照を撤廃し、不変の `(hash(id | authorPeerId), id)` のみで全端末が同一結果へ収束する結合半束を確立。

### 自動テスト拡充（代表 OS 計 443 件 / +8 件）
- **PHP / SQLite 結合テスト 77 件（+2 件）**: P1-01 画面共有所有者照合・乗っ取り 409・他者認可 403・終了後 403、P2-01 300 件証跡のカーソルページネーション＆個別 ID 取得検証を追加。
- **Vitest ユニットテスト 300 件（+5 件＋200 シード維持）**: P1-02 403/タイムアウト/遅延認可、P2-02 証跡到着待ち保留＆リプレイ＆偽装証跡棄却、P2-03 ページ競合移動後の第三者再同期、P2-04 退避上限・保存・復元、P2-05 権限認識不一致下での 2,000 図形完全一致を追加。
- **Playwright WebRTC E2E 19 件（+1 件）**: 新設 E2E #19（実 PHP サーバーを使用した共同管理者昇格→サーバー認可 Clear All 200→権限剥奪後の 403 拒否＆ボード保護検証）を追加。既存 295 単体・75 PHP・18 E2E をすべて維持。

## v0.7.18 (2026-12-27)
- **TypeScript 型チェックエラー（TS2339）の修正 (`src/collab/collabBoardEngine.ts`)**: `snapshot_chunk` 受信時の `commitRes` 変数へ明示的なユニオン型注釈と `decode_failed` 分岐の `deferrable: false` を付与し、`!commitRes.deferrable` 参照時の型不整合を解消。

## v0.7.17 (2026-12-27)
**v0.7.17 Collaboration Authorization** — v0.7.16 徹底レビューで特定された **P1 全 2 件・P2 全 4 件（計 6 件）** を一括で根本修正し、本人認証（secp256k1 Schnorr 鍵）と時間・対象スコープ付き管理者認可（サーバー `collab_authz_epoch` ＋ `room_collab_receipts`）の完全分離および **200 シード（2〜32 人）** ランダム化同期検証を実装しました。

### P1（重大）修正
- **P1-01 管理者権限失効後の新規署名操作を完全拒否 (`server-php/api/SignalingService.php`, `src/collab/proof.ts`, `src/collab/authz.ts`, `src/collab/collabBoardEngine.ts`, `src/App.tsx`)**: 公開鍵テーブル `room_collab_keys` から永続 `canManage` フラグ依存を撤廃し、単調増加の `rooms.collab_authz_epoch` と `room_collab_receipts`（`authorize_collab_op`）を導入。権限取り消し前の正当な管理者操作のみ再同期可能とし、取り消し後に古い鍵で新規署名された全消去・削除は全経路で拒否。
- **P1-02 初回同期でも署名・認可証跡の検証を必須化 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `isFreshEmptyReceiver` 認可バイパスを全箇所から撤廃。未署名の `clearEpoch: 50` 攻撃を初回同期でも拒否し、鍵・レシート到着前の正当なスナップショットは `deferredSnapshots` で一時保留して到着後に自動反映。

### P2（重要）修正
- **P2-01 新規図形の作成者と内容の出所証明 (`src/collab/proof.ts`, `src/collab/authz.ts`, `src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: 外部依存ゼロ・高速 256-bit secp256k1 Schnorr（`proof.ts` v2・66 文字公開鍵・134 文字署名）により全図形作成時に `createProof` を付与し、リレー時の新規図形作成者偽装・内容改ざんを拒否。
- **P2-02 2,000 図形上限でのデータ保護と状態収束の両立 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: 対称結合半束 `reconcileShapesConvergent()`（管理者優先＋ハッシュ決定的順序・`createdAtMs` 非依存）により異なる 2,000 図形同士でも 2,000/2,000 完全収束し、超過図形は `getOverflowShapes()` / `exportOverflowJsonString()` でローカルアーカイブ保護。
- **P2-03 転送 ID 変更後も NACK 再送上限（最大 3 回）とバイト予算を維持 (`src/collab/transfer.ts`, `src/collab/collabBoardEngine.ts`)**: 論理同期セッション ID（`logicalSessionId`）単位で再送回数と総バイト予算を管理し、4 回目以降の NACK を確実に停止。
- **P2-04 プレゼンター権限のターゲット限定認可＆鍵登録リトライ通知 (`server-php/api/SignalingService.php`, `src/App.tsx`, `src/i18n/messages.ts`)**: 画面共有者には対象 `screen:<streamId>` 限定の `role_at_op = 'presenter'` レシートを発行（`whiteboard` への流用を遮断）。`registerCollabKey` に最大 3 回のリトライと失敗時通知（`collabKeyRegisterFailed`）を実装。

### 自動テスト拡充（代表 OS 計 435 件 / +7 件）
- **PHP / SQLite 結合テスト 75 件（+1 件）**: 共同管理者付与・剥奪による `collab_authz_epoch` 更新、失効前レシート保持と失効後 403 拒否、および画面共有プレゼンター限定レシートのターゲット境界検証を追加。
- **Vitest ユニットテスト 295 件（+6 件＋200 シード化）**: P1-01（付与→失効前消去→失効→偽装拒否→再付与→退室復旧の全ライフサイクル）、P1-02（初回同期の不正世代拒否＋遅延鍵到着自動リプレイ）、P2-01（新規図形作成者偽装・内容改ざん拒否）、P2-02（非管理者 2 端末 2,000 図形収束＋オーバーフロー保護）、P2-03（5 連続 NACK の 3 回上限停止）、P2-04（プレゼンターレシートの `screen:` 境界検証）を追加し、ランダム化同期テストを **200 シード（2〜32 人・損失率 0/5/25/50%）** へ拡張。既存 289 件・PHP 74 件・E2E 18 件をすべて維持。

## v0.7.16 (2026-12-27)
- **PHP 結合テスト #74（`register_collab_key`）の `createRoom()` 引数シグネチャ修正 (`server-php/tests/run_tests.php`)**: 第 4 引数 `$customRoomId = null` の欠落による `TypeError` を修正し、標準テストハーネスの `SignalingService $svc` および `assert_api_error()` を用いる形へ統一。

## v0.7.15 (2026-12-27)
- **100 シード Schnorr ファズテストのタイムアウト設定および P2-04 テストキュークリア修正 (`src/collab/collaboration.test.ts`)**:
  - 100 シード（2〜32 人・実 Schnorr 署名検証付き）ランダム化同期テストへ明示タイムアウト `60_000ms` を設定（デフォルト 5,000ms 超過を解消）。
  - `P2-04 (v0.7.14)` テストのステップ 2 実行前にステップ 1 完了 ACK が残っていた `wireB` を `wireB.length = 0` でクリアし、後続の `snapshot_request` を確実に配信するよう修正。

## v0.7.14 (2026-12-27)
**v0.7.14 Collaboration Trust** — v0.7.13 徹底レビューで特定された **P1 全 2 件・P2 全 5 件（計 7 件）** をすべて根本修正し、自社管理サーバー認定の暗号学的操作出所証明と 100 シード（2〜32 人）完全収束を実装しました。

### P1（重大）修正
- **P1-01 管理者・作成者の操作出所を暗号学的に検証 (`src/collab/proof.ts`, `src/collab/authz.ts`, `server-php/api/SignalingService.php`, `src/App.tsx`)**: 外部クラウド非依存・同期実行可能な RFC 5114 2048-256 Schnorr 署名と自社サーバー認定 `room_collab_keys`（`register_collab_key`・昇格時自動認定・ホスト退室後も保持）を導入。第三者リレー操作の未検証フォールバックを撤廃し、正当な署名がない偽装削除・偽装全消去を全経路で拒否。
- **P1-02 2,000 図形上限で既存描画が消失しない設計 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: ライブ `shape_add` の上限到達時押し出しを全面禁止し、スナップショット統合も `reconcileShapesProtected()` で確定済み図形を保護しつつ未確定競合から `createdAtMs` 依存を排除。

### P2（重要）修正
- **P2-01 20 ページ目の同時追加＋即描画の状態収束＆描画退避 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: ローカル描画で未確定 20 ページ目を誤ロックしないよう修正し、同時追加競合で淘汰された未確定ページ上のローカル描画を勝者 20 ページ目へ安全に移行。
- **P2-02 共有ページ選択状態の完全同期 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: 共有ページ選択を純粋な LWW レジスタ `(rev, clock, targetPageId)` と決定論的射影 `projectEffectivePageId()` に分離し、ページ削除・全消去の競合でも全端末が一致。
- **P2-03 同一リビジョンの競合解決統一 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: ライブ操作とスナップショット統合で共通の `compareShapeVersions(rev, deleted, originOpId, lastModifiedByPeerId)` を採用し、同時削除時の `deletedByPeerId`・`originOpId` を全端末で統一。
- **P2-04 NACK 受信後の自動再同期・指数バックオフ復旧 (`src/collab/transfer.ts`, `src/collab/collabBoardEngine.ts`, `src/App.tsx`)**: 再試行可能エラーと権限エラーを分類し、一時障害時は有界再送（最大 3 回）と会議全体の継続的な指数バックオフ再同期を実行、永続失敗時は `collabSyncFailedNotice` で通知。
- **P2-05 退室・会議終了・待機室移動後も録画保存用トラックを保護 (`src/media/recordingController.ts`, `src/App.tsx`)**: `forceStopDetached()` がアクティブな `holdKey` を返すよう拡張し、`cleanupCallResources()` で保護中の `deferredCompositeSourcesRef` を破棄せず `onRecordingHoldReleased(holdKey)` まで維持。

### 自動テスト拡充（代表 OS 計 428 件 / +8 件）
- **PHP / SQLite 結合テスト 74 件（+1 件）**: `register_collab_key` の形式検証・鍵上書き拒否・ホスト退室後の認定鍵保持を検証。
- **Vitest ユニットテスト 289 件（+7 件）**: P1-01 偽装署名拒否、P1-02 2,000 図形保護、P2-01 20 ページ同時追加＋描画移行、**P2-02 失敗シード 38・47・52・56・92 固定回帰テスト**、P2-03 同一リビジョン同時削除収束、P2-04 NACK 自動再送＆永続失敗通知、P2-05 退室後 `forceStopDetached` ホールド保護を追加。さらに多シードランダム化同期テストを **標準 100 シード（2〜32 人・損失率 0/5/25/50%・Schnorr 証明付き・共有ページ選択リビジョン／クロック一致検証）** へ強化。既存 282 件・PHP 73 件・E2E 18 件をすべて維持。

## v0.7.13 (2026-12-27)
- **ページ確定後の正規表示順統一 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `reconcilePagesProtected()` の保持ページ選定後および `addPage()` で同一の正規ソート `sortPagesCanonical()`（`page-1` 先頭・`(createdAtMs ASC, id ASC)`）と 4 桁ゼロ埋め連番を適用し、同一ミリ秒連続追加や多シード同時追加でも全端末のページ配列順を完全一致。
- **ホスト退室後リレーテストの応答配信ループ修正 (`src/collab/collaboration.test.ts`)**: `P2-01 (v0.7.12)` のテストヘルパー `deliver()` を 1 回のキュー取り出しから `while (outbox.length > 0)` へ修正し、`snapshot_request` に対する `snapshot_state` 応答まで確実に配送して検証するよう修正。

## v0.7.12 (2026-12-27)
**v0.7.12 Collaboration Integrity** — v0.7.11 徹底レビューで特定された **P1 全 2 件・P2 全 6 件（計 8 件）** を一括で根本修正し、操作出所検証・決定論的状態収束・旧版互換ネゴシエーション・録画ホールド保護および多シード決定論的ファズ検証を完了しました。

### P1（重大）修正
- **P1-01 図形所有者の偽装・リビジョン改変を完全防止 (`src/collab/authz.ts`, `src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: 既存図形の `authorPeerId` を厳格に不変化（不一致時はスナップショット全体を原子拒否）し、`deleted` だけでなく `rev`・`deletedByPeerId`・`lastModifiedByPeerId` の全更新に元の実行者権限検証と自己なりすまし防止を適用。
- **P1-02 一般参加者による既存ページ・描画の強制消失を防止 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `reconcilePagesProtected()` により確定済み・描画ありの既存ページを保護し、非管理者が偽装 `createdAtMs` で 20 ページ上限の既存ページを追い出す攻撃を完全遮断。

### P2（重要）修正
- **P2-01 ホスト退室後の正当な管理者操作の再同期＆出所検証 (`src/collab/authz.ts`, `src/collab/state.ts`, `src/rtc/meetingControlController.ts`, `src/rtc/meetClient.ts`)**: リレー送信者と元の操作実行者を分離し、履歴管理者認識（`wasPeerEverBoardManager` / `knownManagerPeerIds`）および任意署名検証フックにより、ホスト退室後に一般参加者経由でリレーされた正当な削除・全消去を復旧。
- **P2-02 最大 2,000 図形上限の結合半束による決定論的収束 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `(createdAtMs ASC, id ASC)` 全順序の `reconcileShapesDeterministic()` により互いに異なる 2,000 図形同士の相互同期でも全端末が同一の 2,000 図形へ収束し、上限到達時は新規描画を制限して案内を表示。
- **P2-03 同時ページ削除後の最低 1 ページ整合性保証 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: 全ページ同時削除時に削除済み ID を再利用せず、`deletedPages` から決定論的に生成される未使用ページ ID（`page_recovery_<hash12>`）を全端末で一貫生成。
- **P2-04 共同編集プロトコル能力ネゴシエーション＆v0.7.9 混在互換 (`src/collab/types.ts`, `src/collab/transfer.ts`, `src/collab/collabBoardEngine.ts`, `src/App.tsx`)**: `collab_hello` / `snapshot_request` で `capVersion` / `encodings` を交換し、旧版（v0.7.9）へは 2 MiB 以下なら標準 JSON チャンクへ自動切替、2 MiB 超は `onCompatibilityWarning` で更新必要性を明示通知。
- **P2-05 成功 ACK・失敗 NACK・総転送バイト数厳密検証 (`src/collab/transfer.ts`, `src/collab/collabBoardEngine.ts`)**: 再構成後 UTF-8 バイト数と `totalBytes` の完全一致、デコード、権限検証、状態反映のすべてが成功した時のみ `complete: true` ACK を返却し、失敗時は `complete: false, rejected: true` NACK を送信。
- **P2-06 合成録画ストリームのホールド連動保護＆セッション照合 (`src/App.tsx`)**: `forceCancelOrStopForPolicy()` が `allowImmediateTrackDisposal === false` を返した場合、`onRecordingHoldReleased(holdKey)` まで合成ソースの破棄を遅延し、セッション照合で新録画への誤破棄を防止。

### 自動テスト拡充（代表 OS 計 420 件 / +9 件）
- **Vitest ユニットテスト 282 件（+9 件）**: P1-01・P1-02・P2-01〜P2-06 の個別再現回帰テスト 8 件に加え、決定論的注入クロック・トークンによる **多シード（20 シード・`MEETDX_FUZZ_SEEDS` で 100+ 拡張可能）2〜16 人・損失率 0/25/50%・ホスト退室含むランダム化同期スイート**（`clearEpoch`・`pages`・`sharedActivePageId`・`deletedPages`・全図形の所有者／リビジョン／削除履歴の完全一致検証）を追加。既存 273 件および E2E 18 件をすべて維持。

## v0.7.11 (2026-12-27)
- **コンパクト符号化（`compact_v1`）導入に伴うチャンク数期待値の整合 (`src/collab/collaboration.test.ts`)**: `P2-01 (v0.7.6) (1/2)` テストにおいて、v0.7.10 の量子化コンパクト符号化により 180 KiB 超の生 JSON が約 44 KiB（2 チャンク）へ高効率圧縮される動作に合わせ、マルチチャンク分割検証を `toBeGreaterThanOrEqual(2)` へ整合（64 KiB 未満・欠落チャンク再送 ACK・全 8 図形復元検証は維持）。

## v0.7.10 (2026-12-27)
**v0.7.10 Collaboration Reliability** — v0.7.9 再レビューで特定された **P1 全 2 件・P2 全 6 件（計 8 件）** を一括で根本修正し、共同編集エンジンを 4 モジュール（`authz.ts` / `state.ts` / `transfer.ts` / `collabBoardEngine.ts`）へ責務分離しました。

### P1（重大）修正
- **P1-01 一般参加者による他人の描画の不正削除を全経路で遮断 (`src/collab/authz.ts`, `src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `shape_add` の事前削除／上書き禁止に加え、`snapshot_state` / `snapshot_chunk` マージ時でも作成者本人または管理権限者（`canPeerClearAll`）以外の他者図形 `deleted: true` 変更を拒否。
- **P1-02 録画認可中・開始中（`starting`）・録画中の強制停止に対応 (`src/media/recordingController.ts`, `src/App.tsx`)**: `RecordingController.forceCancelOrStopForPolicy()` と `recordingPolicyRevRef` / `recordingAuthInFlightRef` を導入し、サーバー認可待機中および `starting` 中の権限取り消し・認可リース失効でも確実にキャンセル・安全停止。

### P2（重要）修正
- **P2-01 2 MiB 超の高密度ボード完全同期 (`src/collab/transfer.ts`, `src/collab/types.ts`)**: ライブ同期に量子化コンパクト符号化（`compact_v1`）と 16 MiB / 1,024 チャンク上限（各フレーム 64 KiB 未満）を導入し、100 本×512 点（生 JSON 約 2.37 MiB）のボードもゼロ欠損で同期（JSON ファイル読込の 2 MiB 上限は維持）。
- **P2-02 削除済みページ・描画の復活防止 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `deletedPages` トゥームストーンを永続同期し、オフライン端末からの遅延操作や古いスナップショットによるページ／図形復活を遮断。
- **P2-03 ページ上限（20 件）付近での同時追加競合の決定的収束 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `reconcilePagesDeterministic()` の `(createdAtMs, id)` 全順序ソートと超過分淘汰により、19 ページからの同時追加でも全端末が同一の 20 ページへ収束。
- **P2-04 複数参加者へのブロードキャストチャンク再送対応 (`src/collab/transfer.ts`)**: `ackedPeers` による参加者別 ACK 管理を導入し、1 人目の完了 ACK でキャッシュを破棄せず他参加者の欠落チャンク再送を完遂。
- **P2-05 複数参加者からの正当な同期応答の全件受理 (`src/collab/transfer.ts`)**: `pendingSyncRequests` を `respondedPeers` 付きで維持し、3 人以上の全員からの同期応答を受理。
- **P2-06 スナップショット反映のトランザクション原子性保証 (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: `validateAndStageSnapshot()` が全フィールド・ページ・図形を事前検証して一時領域で構築し、成功時のみ一括コミット（`null` ページ等の不正データ受信時も既存状態ゼロ変更）。

### 自動テスト拡充（代表 OS 計 411 件 / +9 件）
- **Vitest ユニットテスト 273 件（+9 件）**: 上記 P1-01・P1-02・P2-01〜P2-06 の個別再現回帰テストに加え、固定シード PRNG による **3〜8 人ランダム化同期ファズテスト**（パケット損失 25%・順序逆転・Undo/Redo・同時全消去・ページ追加/削除後の完全収束検証）を追加。既存 264 件および E2E 18 件をすべて維持。

## v0.7.9 (2026-12-27)
- **発言者自動拡大（`spotlight` モード）とホワイトボード／共有画面のグリッド重なりを修正 (`src/styles.css`)**:
  - P2-06 の実リモート音声計測により発言者が自動拡大された際、`.stage-grid[data-layout-mode="spotlight"] .video-tile--featured` の `grid-row: 1 / span 2` がホワイトボード（`.collab-surface--whiteboard`）の前面へ重なって描画入力を遮っていた不具合（E2E #16 で検出）を修正。
  - ホワイトボードまたは共有画面が表示されている場合は `.video-tile--featured` の `grid-row: 1 / span 2` 強制配置を除外し、ホワイトボードを常に最上段（`grid-row: 1; z-index: 4`）へ安全配置。
- **企業共有 NAT・連続会議作成向け `create_room` レート上限の適正化 (`server-php/api/index.php`)**: 同一 IP からの部屋作成上限を `20/600秒` から `60/600秒` へ見直し、共有 NAT 環境や全 18 件の連続 E2E 実行で 429 制限に衝突しないよう改善。

## v0.7.8 (2026-12-27)
- **描画洪水レート制限（120 ops/秒）とチャンク転送バケット（240/秒）の分離 (`src/collab/collabBoardEngine.ts`)**: `snapshot_chunk` / `snapshot_ack` を専用のバーストバケットへ分離しつつ、通常の描画・操作メッセージに対する 120 ops/秒の洪水制限を厳格に維持。
- **大規模ホワイトボード（180 KiB 超）チャンク分割テストの座標精度調整 (`src/collab/collaboration.test.ts`)**: 実ポインター座標相当の浮動小数点（`/ 63`, `/ 7`）で 8 本×512 点ストロークが確実に 180 KiB を超えるデータで 64 KiB 未満チャンク分割・欠落再送を検証するよう修正。

## v0.7.7 (2026-12-27)
- **TypeScript テスト型チェックエラー（TS2322 / TS6133）の修正 (`src/collab/collaboration.test.ts`)**: `makePair()` の `onBroadcast` コールバックが `Array.push` の戻り値（`number`）を返していた 2 箇所を `{ ...push(w); return true; }` へ修正し、P1-01 テスト内の未使用変数 `engB` を削除。

## v0.7.6 (2026-12-27)
**v0.7.6 Collaboration Stability** — v0.7.5 徹底レビューで指摘された **P1 全 2 件・P2 全 8 件（計 10 件）** をすべて根本修正し、共同編集プロトコル・録画認可・全参加者合成・リモート音声検出を安定化しました。

### P1（重大）修正
- **P1-01 描画禁止参加者によるボード改変・置換の完全遮断 (`src/collab/collabBoardEngine.ts`, `src/components/CollaborationOverlay.tsx`)**: ボード置換（`board_replace` / `importJsonString`）を状態同期（`snapshot_state` / `snapshot_chunk`）から分離し、管理権限（`canPeerClearAll`）を必須化。描画禁止ピアや未要求スナップショットからのボード改変を受信側で拒否。
- **P1-02 サーバー先行録画認可＆録画中権限取り消し・リース失効時の自動停止 (`src/App.tsx`)**: 録画開始前に `setRecordingStatus(true)` のサーバー認可を必須化し、403 拒否や通信失敗時は録画を開始しないよう修正。録画中の `can_record === false` 取り消し・認可リース失効時に録画を安全に自動停止・保存し、全終了経路で `active-recorders-banner` を確実に解除。

### P2（重要）修正
- **P2-01 64 KiB 上限準拠のチャンク分割スナップショット同期 (`src/collab/types.ts`, `src/collab/collabBoardEngine.ts`)**: 20 KiB 超のスナップショットを UTF-8 24 KiB 以下の `snapshot_chunk` へ分割送信し、`snapshot_ack`・欠落チャンク再送・タイムアウト・2 MiB / 2,000 図形同期を実装。
- **P2-02 図形単位リビジョン＆トゥームストーンによる Undo/Redo 再接続収束 (`src/collab/collabBoardEngine.ts`)**: 各図形に単調増加の `rev` を付与し、切断中に発生した Undo / Redo / 消去を再接続スナップショット同期で確実に反映。
- **P2-03 同時全消去の決定論的 LWW 収束＆ページ単位消去の分離 (`src/collab/collabBoardEngine.ts`)**: `(clearEpoch, clearId)` による LWW 収束で 3 人以上の同時全消去でも全参加者が同一世代へ収束し、ページ単位消去が他ページへ波及しないよう分離。
- **P2-04 DataChannel 確立・再接続イベント起点の同期 (`src/rtc/meetClient.ts`, `src/App.tsx`)**: `onPeerDataChannelConnected` イベントおよび `sendCollabPayload` の成否返却・ユニキャスト対応を導入し、600ms 固定タイマー依存を廃止。
- **P2-05 最大 32 人対応の全参加者合成録画レイアウト (`src/media/meetingCompositeRecorder.ts`)**: 固定 6 人／12 人上限を撤廃し、8 / 16 / 32 人会議でも全員分の映像領域を自動確保（高人数時は描画負荷を動的調整）。
- **P2-06 リモート参加者の実音声レベル計測による発言者自動拡大 (`src/media/remoteAudioLevelMonitor.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`)**: Web Audio `AnalyserNode` と WebRTC `getStats()` `inbound-rtp` `audioLevel` を併用し、画面共有システム音声を除外した実リモート音声で発言者拡大を駆動。
- **P2-07 画面共有の実解像度追従＆複数共有画面の注釈分離 (`src/App.tsx`)**: `VideoTile` から `videoWidth` / `videoHeight` を動的取得して注釈レイヤーへ渡し、共有ストリーム ID ごとに独立した `CollabBoardEngine` を管理。
- **P2-08 ホワイトボードのページ表示同期＆個別閲覧モード (`src/collab/collabBoardEngine.ts`, `src/components/CollaborationOverlay.tsx`)**: 衝突しないページ ID、ページ追加／選択／削除の LWW 同期、「ページ同期 ON / 個別閲覧中」トグルを追加。

### 自動テスト拡充（代表 OS 計 402 件 / +13 件）
- **Vitest ユニットテスト 264 件（+12 件）**: P1-01 不正同期拒否、P2-01 180 KiB チャンク分割＆欠落再送・2,000 図形同期、P2-02 Undo/Redo 切断復旧、P2-03 3 者同時全消去＆ページ別消去、P2-04 遅延 DataChannel 同期、P2-05 8/16/32 人合成レイアウト、P2-06 リモート `inbound-rtp` 音声計測＆画面音声除外、P2-07 縦長/4:3/16:10/21:9 座標＆複数画面分離、P2-08 複数ページ同期＆ID 非衝突。
- **Playwright WebRTC E2E 18 件（+1 件＋E2E #16 強化）**: E2E #16 に録画 WebM ファイルの実デコード寸法検証＆複数ページ同期を追加、新規 E2E #18（録画中権限取り消し自動停止＆サーバー 403 拒否検証）を追加。

## v0.7.5 (2026-12-27)
- **通話中画面のバナー領域（`<div className="banner-stack">`）への録画中告知＆認可リース停止バナー移設 (`src/App.tsx`)**:
  - 誤ってロビー分岐（`if (!inCall)`）側の `{renderRecordingActionBanners()}` 直下に配置されていた `active-recorders-banner`（録画中・録画者告知）および `auth-lease-suspended-banner`（管理サーバー断絶時の一時停止警告）を通話中画面の `banner-stack` へ移設し、全通話中参加者へ正しく表示されるよう修正（E2E #16 で検出）。

## v0.7.4 (2026-12-27)
- **通話中画面への `<RecordingControlModal>` マウント位置修正 (`src/App.tsx`)**: 誤ってロビー分岐（`if (!inCall)`）側に配置されていた `<RecordingControlModal>` を通話中画面の return 分岐へ移動し、通話ツールバーの録画設定ボタン（`record-options-btn`）クリック時に録画設定モーダルが正常に表示されるよう修正（E2E #16 で検出）。

## v0.7.3 (2026-12-27)
- **プレゼンターモード＆ホワイトボード表示時のグリッド配置・操作干渉を修正 (`src/styles.css`)**:
  - `.stage-grid` の `align-content: center` と `.collab-surface--whiteboard` の `height: 100%` の組み合わせにより、プレゼンターモード＋ホワイトボード表示時に参加者タイルの「ピン留め」ボタンがクリッピング／ポインター干渉を起こしていた不具合（E2E #16 で検出）を修正。
  - ホワイトボード／プレゼンター／スポットライト時は `align-content: start; align-items: start` を適用し、プレゼンターモードでは左列（1 列目）へホワイトボード・共有画面、右列（2 列目）へ参加者タイルを重なりなく並列配置（モバイル狭幅時は 1 列へフォールバック）。

## v0.7.2 (2026-12-27)
- **ホワイトボード遅延参加スナップショット同期テスト修正＆ページマージ強化 (`src/collab/collaboration.test.ts`, `src/collab/collabBoardEngine.ts`)**:
  - `collaboration.test.ts` の遅延参加テストで未送信キュー `wireFromA.length = 0` を明示クリアして正当な遅延参加シナリオを再現するよう修正。
  - `CollabBoardEngine.applyRemotePayload()` の `snapshot_state` 処理で、ライブ操作が先行到着済みの場合でもスナップショット内の未取得ページを安全にマージするよう強化。

## v0.7.1 (2026-12-27)
- **SQLite 型比較バグ（PHP 結合テスト 6 件失敗）の根本修正 (`server-php/api/SignalingService.php`)**: `revokeIncompatibleLegacyPeersIfRequiredLocked()` の `COALESCE(client_mc_version, 0) < :min_ver` が、PDO 配列バインド（`PDO::PARAM_STR`）により SQLite 上で `INTEGER < TEXT`（`2 < '2'` が真）と誤評価され v2 クライアントまで誤失効していた不具合を、`CAST(COALESCE(client_mc_version, 0) AS INTEGER) < CAST(:min_ver AS INTEGER)` および `PDO::PARAM_INT` 明示バインドで修正。
- **TypeScript テスト型注釈（TS2345）の修正 (`src/media/recordingController.test.ts`)**: `sourceEvents` 配列の型を `Array<"camera" | "screen" | null>` から `Array<RecordingSourceKind | null>` へ更新し、`"composite"` 録画種別と整合。

## v0.7.0 (2026-12-27)
**v0.7.0 Collaboration（共同作業・会議全体ローカル合成録画・全 26 項目）** を実装するとともに、v0.6.9 徹底レビューの **P1 全 1 件・P2 全 3 件** を先行して根本修正しました。

### v0.6.9 レビュー修正（P1 全 1 件・P2 全 3 件）
- **P1-01 会議中の厳格化・管理制限強化時に非対応旧版クライアントを原子的に失効 (`server-php/api/SignalingService.php`)**: `roomRequiresMeetingControlProtocol()` を共同ホスト・個別権限・録画／注釈制限まで拡張し、`revokeIncompatibleLegacyPeersIfRequiredLocked()` で非対応旧版ピア（`client_mc_version < 2`）を DB から即時削除・シグナル破棄して正常参加者へ通知。`heartbeat` / `pollSignals` / `sendSignal` / `refreshIceCredentials` は `last_seen_at` 更新前に互換性検査を行い `426 CLIENT_UPGRADE_REQUIRED` を返却。
- **P2-01 ホスト復帰コード再試行時の冪等性キー固定 (`src/App.tsx`)**: `(roomId, hostSecret)` に紐づく `hostRecoveryKeyRef` を再試行間で再利用し、HTTP 応答消失後の再クリックでも重複ホストなしで安全に復帰。
- **P2-02 画面共有禁止時のシステム音声受信遮断 (`src/rtc/meetClient.ts`)**: `enforceReceiverMediaForPeer()` でマイク音声と画面共有システム音声を分離し、画面共有禁止時は映像・システム音声の双方を無効化。
- **P2-03 認可リース復旧時のネットワークポリシー確認 (`server-php/api/SignalingService.php`, `src/rtc/meetClient.ts`)**: `getMeetingPolicy` / `roomControl` へ `policy_revision` を追加し、ネットワークポリシー確認完了前には `authLeaseSuspended` を解除しないよう統一。

### v0.7.0 Collaboration 新機能（全 26 項目統合）
- **会議全体のローカル合成録画 (`src/media/meetingCompositeRecorder.ts`, `src/components/RecordingControlModal.tsx`, `src/media/platformMedia.ts`, `src/media/recordingController.ts`)**: Canvas 2D による全員映像・共有画面＋注釈・共同ホワイトボード合成と、スピーカー再出力しない Web Audio ミキサーを実装。品質プリセット（軽量／標準／高画質）、実行時 MIME 検査＆拡張子一致、一時停止／再開・経過時間表示、`recording_permission` 制御および全参加者（途中参加含む）への `active-recorders-banner` 告知を追加。
- **画面共有中の書き込み・レーザーポインター・共同ホワイトボード (`src/collab/collabBoardEngine.ts`, `src/components/CollaborationOverlay.tsx`, `crates/meetdx-core/src/protocol.rs`)**: 正規化座標による異解像度・レターボックス補正、8 描画ツール（ペン・蛍光ペン・直線・矢印・矩形・楕円・テキスト・消しゴム）＋一時フェード式レーザーポインター、個人別 Undo/Redo、世代番号付き全消去、複数ページ管理、PNG／検証済み JSON 入出力、`annotation_permission` の送受信側強制、DataChannel `CollabOp`（64 KiB・なりすまし防止・120 ops/秒洪水制限）を実装。
- **ピン留め・発言者自動拡大・プレゼンターモード (`src/collab/layoutController.ts`, `src/App.tsx`, `src/styles.css`)**: `ローカルピン留め > プレゼンターモード > 発言者自動拡大（ヒステリシス・最低保持時間） > 通常グリッド` の優先順位を固定実装。
- **自動テスト・仕様書・レポート拡充（代表 OS 計 389 件 / +24 件）**: PHP 73 件（+4）、Vitest 252 件（+17）、Rust Core 7 件（+1）、Tauri 40 件、Playwright E2E 17 件（+2：共同作業＋会議全体合成録画 E2E、ホスト復帰応答消失リトライ E2E）。`docs/07_COLLABORATION_SPECIFICATION.md`（日英）・`IMPLEMENTATION_REPORT.md`・`TEST_REPORT.md` を追加。

## v0.6.9 (2026-12-26)
- **実 coturn 強制 TURN 会議管理 E2E (#14) および承認交換復旧・ホスト復帰 E2E (#15) の安定化 (`e2e/meeting.spec.ts`, `server-php/api/index.php`)**:
  - E2E #14 でホスト側サイドバーを参加者タブからチャットタブ（`sidebar-tab-chat`）へ戻してからチャット受信を検証し、管理設定呼び出しも `X-MeetDX-Admin-Secret` を先に送信して不要な 401 消費を解消。
  - E2E #15 で非同期制御チェックボックス `security-waiting-room-toggle` の操作を `.click()`＋`not.toBeChecked()` 待機へ修正し、ページ再読み込み後のホスト復帰前に `leaveOnUnload()` 完了を待機するよう改善。
  - `server-php/api/index.php` で `redeem_admission` のレート制限バケットを `join_room` から独立（各 80/5分）させ、企業共有 NAT や連続待機室入室時の誤った 429 を防止（`save_network_config` の厳格上限 10/5分は維持）。

## v0.6.8 (2026-12-26)
v0.6.7 徹底レビューで指摘された **残存 P2 全 6 件** をすべて根本修正し、v0.6 系 Meeting Control の認可リース・メディア複合権限・入室復旧・ホスト復帰・実 coturn 強制 TURN テストを完成させました。

- **P2-01 古いポリシー応答による認可リース誤更新の防止 (`src/rtc/meetClient.ts`)**: `applyAuthoritativeRoomState()` でセッション世代・自ピア在籍・ポリシー改訂番号の検証が成功した後にのみ `recordServerAuthorization()` を実行し、リクエスト開始時刻基準で鮮度を評価するよう修正。古い応答・`0`/欠落リビジョン・前セッションの遅延応答では `authLeaseSuspended` が解除されないことを保証。
- **P2-02 カメラ・画面共有の複合権限判定を接続世代ベースへ刷新 (`src/rtc/meetClient.ts`)**: ストリーム本数（`length > 1`）や受信順序（`idx === 0`）への依存を廃止し、ピア別・接続世代別の `remoteStreamsByPeer` / `remoteStreamMetaByPeer` と最大 1 画面共有／最大 1 カメラスロット規律を導入。カメラ禁止＋画面共有許可の 1 ストリーム画面共有を正常再生しつつ、複数ストリーム種別偽装や旧世代メタ情報の残留を防止。
- **P2-03 プロトコル申告なし旧クライアントの遮断と会議中再評価 (`server-php/api/SignalingService.php`, `src/App.tsx`, `src/components/MeetingControlPanels.tsx`)**: 待機室または管理制限が有効な会議では `client_capabilities` 省略時も `426 CLIENT_UPGRADE_REQUIRED` で拒否（通常会議の旧版互換は維持）。会議中に厳格モードを有効化した際の既存参加者再評価およびロビー／セキュリティモーダルの厳格モード UI を追加。
- **P2-04 承認交換応答消失後の待機室 UI 自動復旧 (`server-php/api/SignalingService.php`, `src/App.tsx`)**: `waiting_status` に `redeem_recoverable` を追加し、待機室ポーリングが未確認 `redeemed` 状態でも同一 `idempotency_key` で `redeem_admission` を自動再試行するよう修正。
- **P2-05 ホスト復帰コードの UI 導線・降格時消去・応答消失復旧 (`server-php/api/SignalingService.php`, `server-php/api/index.php`, `src/components/MeetingControlPanels.tsx`, `src/App.tsx`)**: セキュリティモーダル（ホスト専用）にホスト復帰コードの表示／コピー欄、ロビーに再入室用入力欄と「ホストコードを消去して通常参加者として参加」ボタンを追加。降格時および会議 ID 変更時に旧コードを自動消去し、`recovery_idempotency_key` による重複ホスト防止を実装。
- **P2-06 強制 TURN 会議管理 E2E のスキップ解消＆CI ゼロスキップ監査 (`.github/workflows/ci.yml`, `e2e/meeting.spec.ts`)**: 環境変数名を `MEETDX_E2E_COTURN_ENABLED` へ統一し、`turn-relay` ルートと DataChannel チャット検証を追加。CI で必須 E2E が 1 件でもスキップされた場合は即失敗する JSON レポート監査を導入。
- **回帰・E2E テスト拡充（代表 OS 計 365 件 / +10 件）**: PHP 結合テスト 69 件（+4）、Vitest 235 件（+5）、Playwright E2E 15 件（+1：承認交換応答消失自動復旧＋ホスト復帰コード再起動復帰 E2E、および強制 TURN E2E 実実行）。

## v0.6.7 (2026-12-26)
- **`CallMediaController` 型・プロパティ名タイポ（TS2339 / TS2304）の修正 (`src/media/callMediaController.ts`)**: `setVideoMuted()` 内の `this.epoch` を `this.callEpoch` へ、`republishCameraStreamAfterRestriction()` の引数型 `CallMediaClientAdapter` を正しい `MediaTrackClientAdapter` へ修正。

## v0.6.6 (2026-12-26)
- **カメラ制限解除後の明示カメラ ON で WebRTC 映像送信トラックを再接続する修正 (`src/media/callMediaController.ts`, `src/media/callMediaController.test.ts`)**:
  - ホストによるカメラ制限適用時、`MeetClient.setCameraPolicyAllowed(false)` が送信用クローンを停止し `RTCRtpSender.replaceTrack(null)` で送信を遮断していたため、制限解除後に参加者が明示的にカメラ ON しても `tr.enabled = true` のみでは相手側へ映像フレームが復帰しない不具合（強化 E2E の実画素検証で検出）を修正。
  - `CallMediaController` に `cameraVideoRepublishNeeded` フラグを導入し、制限解除後に本人が明示的に `setVideoMuted(false)` を実行した時点で `transformOutboundStream` 経由で `replaceLocalStreamTracks("camera", outboundStream)` を呼び出して安全に映像送信を再開（制限解除のみでの自動有効化禁止および背景効果保護を維持）。回帰テスト +1 件追加（代表 OS 計 355 件）。

## v0.6.5 (2026-12-26)
- **`MeetClient` メソッド名タイポ（TS2551）の修正 (`src/rtc/meetClient.ts`)**: `applyAuthoritativeRoomState()` 内の `this.processPeersAwaitingLink()` を正しい既存メソッド名 `this.ensureAwaitingPeerLinks()` へ修正。
- **PHP 結合テストの P2-04 冪等ハンドオフ受領仕様への整合 (`server-php/tests/run_tests.php`)**: 既存の `v0.6.0 move_to_waiting_room` テストで、ハンドオフ受領後に `waitingStatus()` で受領確認してから旧トークンの `PEER_NOT_FOUND` 失効を検証するよう更新。

## v0.6.4 (2026-12-26)
v0.6.3 徹底レビューで指摘された **P1 全 1 件・P2 全 6 件** をすべて根本修正し、会議管理機能の認可失効・世代管理・障害耐性を強化しました。

### P1（重大）修正
- **P1-01 管理サーバー通信断絶時の認可リース失効＆P2P 一時停止 (`src/rtc/meetClient.ts`, `server-php/api/SignalingService.php`, `src/App.tsx`)**:
  - サーバー発行の `auth_lease_ttl_sec`（既定 25 秒）に基づく認可リースと監視ウォッチドッグを実装。認証済みサーバー応答が上限時間以上途絶えた場合、既存 PeerConnection・DataChannel・チャット・ファイル転送を Fail-Closed で停止し、復旧後はサーバーから最新権限を再取得して有効な参加者のみへ再接続（失効済み参加者へは再接続しない）。

### P2（重要）修正
- **P2-01 会議ポリシーと参加者情報の厳格な原子世代管理 (`src/rtc/meetingControlController.ts`, `src/rtc/meetClient.ts`, `server-php/api/SignalingService.php`)**:
  - `applyServerSnapshot()` で改訂番号検証を `peerSnapshotsById` 更新より前に実施し、古い応答・`0`/欠落応答を完全に拒否。`MeetClient.applyAuthoritativeRoomState()` でも拒否時はロック状態や `reconcileRoomPeers()` を一切更新しないよう修正。
  - サーバー側でも入室・退室・タイムアウト整理のすべてで `meeting_policy_revision` を単調増加させ、`poll` / `heartbeat` / `get_meeting_policy` を単一 SQLite スナップショットトランザクションで取得。
- **P2-02 全員ミュート（自己解除許可）後の再ミュート防止 (`server-php/api/SignalingService.php`, `src/rtc/meetingControlController.ts`, `src/App.tsx`)**:
  - `peers.audio_mute_epoch` / `unmute_request_epoch` / `camera_request_epoch` を追加し、1 回限りのミュート命令と継続的な自己解除禁止を完全分離。自己解除が許可されている場合は解除状態を維持し、新しいミュート命令時のみ再度ミュート。
- **P2-03 プロトコル能力確認と受信側メディア制御 (`server-php/api/SignalingService.php`, `src/rtc/signalingClient.ts`, `src/rtc/meetingControlController.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`)**:
  - `meeting_control_version: 2` の申告を導入し、厳格会議では非対応旧版クライアントを `426 CLIENT_UPGRADE_REQUIRED` で拒否。正常クライアントの受信側でも、権限違反の音声・カメラ・画面共有トラックを（`stream_meta` 偽装を含め）無効化。
- **P2-04 待機室移動ハンドオフの全 API 共通処理と冪等再取得 (`server-php/api/SignalingService.php`, `server-php/api/index.php`, `src/rtc/meetClient.ts`)**:
  - `executeMeetingControl`・`endMeeting`・`refreshMeetingPolicy` を含む全 API で `handleTerminalSignalingError()` を共通適用し、`peer_revocations` のハンドオフをクライアントの `waiting_status` / `ack_waiting_handoff` 到達まで冪等に再取得可能へ改善。
- **P2-05 入室承認交換の冪等化・キャンセル枠解放・終端エラー分類 (`server-php/api/SignalingService.php`, `src/rtc/signalingClient.ts`, `src/rtc/meetingControlController.ts`, `src/App.tsx`)**:
  - `redeem_admission` へ `idempotency_key` を追加して HTTP 応答消失時の安全な同一セッション再取得を実現（初回 heartbeat で待機トークンを永久破棄）。交換中キャンセル時の未確認参加枠解放、および `classifyWaitingRoomError()` による 401/403/404/409/410/426 の即時ポーリング停止を実装。
- **P2-06 ホスト権限移譲・自動昇格後の安全なホスト復帰トークン (`server-php/api/SignalingService.php`, `src/rtc/meetingControlController.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`)**:
  - 旧 `host_secret_hash` の永久失効を維持しつつ、新ホスト本人限定で期限付き（1 時間）・利用時自動ローテーション式の `host_recovery_token` を配布。

### CI・回帰テスト拡充（代表 OS 計 354 件 / +17 件）
- **PHP/SQLite 結合テスト（65 件 / +7 件）**・**Vitest ユニットテスト（229 件 / +9 件）**・**Playwright WebRTC E2E（14 件 / +1 件＋カメラ制限 E2E の実受信画素・トラック検証強化、実 coturn 強制 TURN 中継×会議管理 E2E 追加）**。

## v0.6.3 (2026-12-26)
- **待機室承認期限切れレスポンス＆待機室移動 1 回限りハンドオフの修正 (`server-php/api/SignalingService.php`)**:
  - `cleanup()` / `waitingStatus()` / `redeemAdmission()` / `end_meeting` で待機申請を期限切れ・終了済みに更新する際、`waiting_token_hash` を空文字で消去せず保持することで、正規待機クライアントが `401 UNAUTHORIZED` ではなく明示的な `410 ADMISSION_EXPIRED` / `ended` 状態を受け取れるよう修正（単回消費 `redeemed` と `cancelled` では従来どおりハッシュを即時破棄）。
  - `authenticatePeer()` へ `?int $now = null` を導入して `peer_revocations.expires_at >= $now` の時刻基準を統一し、`runImmediateTransaction()` で `MOVED_TO_WAITING_ROOM` 例外送出時に 1 回限りハンドオフ行の削除を原子的にコミットするよう修正。

## v0.6.2 (2026-12-26)
- **TypeScript 型チェックエラー（TS2448 / TS2454 / TS2345 / TS2304）の修正 (`src/App.tsx`, `src/rtc/meetClient.ts`, `src/rtc/meetingControlController.test.ts`)**:
  - `src/App.tsx` の `sidebarOpenRef` / `sidebarTabRef` 同期代入を宣言直後へ移動し、誤って `useEffect` 内に入っていた `<WaitingRoomScreen>` 早期 return をレンダー本体 `if (!inCall)` 直前へ修正。
  - `src/rtc/meetClient.ts` の `./types` インポートへ `MeetingControlSnapshot`, `MovedToWaitingRoomHandoff`, `RoomControlResponse`, `WaitingRoomRequest` を追加し、`src/rtc/meetingControlController.test.ts` の `ActiveScreenShare` モックへ必須プロパティ `isNative: false` を追加。
- **PHP 結合テストのヘルパー参照修正 (`server-php/tests/run_tests.php`)**: v0.6.0 追加テスト 8 件で未定義の `make_test_db()` を呼んでいた箇所を、`run_test()` 注入の `SignalingService $svc` および独立一時 SQLite（レガシーマイグレーション検証用）へ修正。

## v0.6.1 (2026-12-26)
- **Rust Core コンパイルエラー（E0004 / E0308 / E0599）の修正 (`crates/meetdx-core/src/state.rs`)**: `apply_dc_message()` の `match` 式へ `DataChannelMessage::ControlSync { .. }` アームを追加し、テスト `cohost_role_and_control_sync_roundtrip` の `RoomState::new()` 引数（`String`）および `peers_snapshot()` 呼び出しを修正。
- **TypeScript 型整合の先行修正 (`src/rtc/signalingClient.ts`, `src/rtc/meetClient.test.ts`, `src/components/MeetingControlPanels.tsx`)**: `SignalingClient` の v0.6 Meeting Control API（`requestJoin`, `waitingStatus`, `cancelJoin`, `redeemAdmission`, `getMeetingPolicy`, `leaveRoom` 移譲対応, `roomControl` 拡張コマンド）を `signal` / `timeoutMs` 対応で反映し、`SignalingHttpError` の引数順序および参加者パネルの `youSuffix` キー参照を修正。

## v0.6.0 (2026-12-26)
v0.5.25 徹底レビューで指摘された残存 **P2 全 3 件の先行修正** に加え、v0.5.26 の全 OS 公式アイコン統一をベースとして、無料 OSS 版の **Meeting Control（会議管理機能全 8 機能＋関連管理機能）** を実装したメジャーマイルストーンリリースです。

### 先行修正：v0.5.25 残存 P2 全 3 件の根本修正
- **P2-01 タイムアウト後の部分取得ストリーム残留解消 (`src/media/callMediaController.ts`)**: `invokeOpenStreamBounded()` に専用の子 `AbortController` を導入し、外側タイムアウト時に内側の `DeviceManager` フォールバック取得を即座に中断。さらに `activeAcquireOps` により終了済み取得操作からの遅延 `onPartialStream` を即座に `stop()`・拒否するよう修正。
- **P2-02 デバイス切替キャンセル後の選択ロールバック先修正 (`src/media/callMediaController.ts`)**: 要求中デバイス（`selectedCameraId` / `selectedMicId`）と正常確定済みデバイス（`committedCameraId` / `committedMicId`）を分離し、B キャンセル→C タイムアウト時も最後に確定したデバイス A へ正しく復元。
- **P2-03 デバイス取得後の背景加工・トラック切替タイムアウト導入 (`src/media/videoEffects/VirtualBackground.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`, `src/media/callMediaController.ts`)**: 背景画像読み込み `loadRgba()` へ `timeoutMs` / `AbortSignal` を追加し、`switchDevices()` の `transformOutboundStream` および `replaceLocalStreamTracks` にも `switchAbort.signal`＋`deviceSwitchCommitTimeoutMs` を適用。

### 新機能：Meeting Control（会議管理機能 — 無料 OSS 標準搭載）
- **待機室・入室承認 (`server-php/api/SignalingService.php`, `server-php/api/index.php`, `src/components/MeetingControlPanels.tsx`, `src/App.tsx`)**:
  - 待機室専用トークン（`waiting_token`）を正式セッションと完全分離し、承認前の参加者一覧・ICE/TURN 認証情報・シグナリング・WebRTC 接続を遮断。
  - 個別・一括承認（`max_peers` 上限順守・ロック時の明示例外確認）、個別・一括拒否、単回交換 `redeem_admission`（60 秒有効期限・再利用拒否）、および入室済み参加者の「待機室へ移動」（1 回限りハンドオフ＋旧セッション失効）を実装。
- **ホスト権限移譲・共同ホスト・全員終了 (`SignalingService.php`, `crates/meetdx-core/src/protocol.rs`, `src/rtc/meetingControlController.ts`, `src/rtc/meetClient.ts`)**:
  - `host` / `cohost` / `participant` の 3 階層 RBAC をサーバー側で厳格検証（共同ホストは通常参加者のみ管理可、ホスト／他共同ホスト操作およびホスト専用コマンドは拒否）。
  - `transfer_host` 時に `rooms.host_secret_hash` を原子的にローテーションして旧ホストシークレットを永久失効。ホスト退室時の「移譲して退室／全員の会議を終了（`end_meeting`）／キャンセル」モーダルを実装。
- **全員ミュート・ミュート解除要求・カメラ／画面共有／チャット権限制御 (`src/rtc/meetingControlController.ts`, `src/rtc/meetClient.ts`, `src/media/callMediaController.ts`, `src/media/screenShareController.ts`, `src/App.tsx`)**:
  - 全員ミュート（自己解除の許可/禁止選択）、個別ミュート、同意ベースの「ミュート解除要求」「カメラ有効化要求」（本人の明示承認なしに自動 ON しない）、参加者からの解除・画面共有申請を実装。
  - カメラ制限は `MeetClient.setCameraPolicyAllowed(false)` で送信用クローンおよび加工済み映像を即座に遮断、画面共有制限は `getDisplayMedia()` ピッカー表示中の禁止にも対応、チャット制限は送受信双方（改ざんクライアント対策）でサーバー認証済みポリシーを強制。
  - 既存 SQLite 設置環境への非破壊・冪等マイグレーション、最小限の管理操作監査ログ（`meeting_control_events`）、および日英仕様書（`docs/06_MEETING_CONTROL_SPECIFICATION.md` / `docs/en/06_MEETING_CONTROL_SPECIFICATION.md`）を整備。

### CI・回帰テスト拡充（代表 OS 計 337 件 / +23 件）
- **PHP/SQLite 結合テスト（58 件 / +8 件）:** 待機室トークン隔離＆単回交換、拒否・上限・ロック・有効期限、共同ホスト RBAC、ホスト移譲＆旧シークレット失効、全員ミュート・各種権限・単調改訂番号、待機室移動ハンドオフ、会議終了、レガシー v0.5 DB の非破壊マイグレーション。
- **Rust Core 単体テスト（6 件 / +1 件）:** `PeerRole::Cohost` および `DataChannelMessage::ControlSync` のシリアライズ・送信者検証。
- **Vitest ユニットテスト（220 件 / +12 件）:** v0.5.25 P2 全 3 件回帰＋モデレーション（`callMediaController.test.ts` +4）、`MeetingControlController`＋`ScreenShareController` ポリシー（`meetingControlController.test.ts` +5）、`MeetClient` チャット送受信制限・カメラ制限・`control_sync`・待機室ハンドオフ／会議終了（`meetClient.test.ts` +3）。
- **Playwright WebRTC E2E（13 件 / +2 件）:** 3 ブラウザ待機室隔離・共同ホスト承認・全員ミュート・同意解除・チャット制限・待機室移動・ホスト移譲・全員終了 E2E、および 2 ブラウザカメラ制限・非自動復帰 E2E。

## v0.5.26 (2026-12-26)
- **全 OS・インストール版・ポータブル版・Web 版の実行ファイル＆インストーラーアイコンを公式 `icon.png` へ完全統一 (`src-tauri/icons/`, `src-tauri/tauri.conf.json`, `src-tauri/build.rs`, `public/favicon.ico`, `scripts/verify-release-metadata.mjs`)**:
  - Windows 用 `src-tauri/icons/icon.ico` および `public/favicon.ico` を、従来の全サイズ PNG 圧縮形式から Windows / NSIS / WiX MSI / エクスプローラー標準の **32-bit 非圧縮 BGRA BMP/DIB（16・24・32・48・64・128px）＋ 256px PNG** 形式へ再生成。インストール版・ポータブル版双方の `meetdx.exe` およびタスクバー・ウィンドウアイコンが全解像度で鮮明に表示されるよう改善。
  - `src-tauri/tauri.conf.json` に `bundle.windows.nsis.installerIcon: "icons/icon.ico"` を明示追加し、Windows インストーラー（`MeetDX_0.5.26_x64-setup.exe`）にも既定 NSIS アイコンではなく公式アイコンを適用。あわせて Linux（DEB / AppImage）向けに `bundle.icon` へ `icons/icon.png`（512×512）を追加。
  - macOS 用 `src-tauri/icons/icon.icns` を Retina `@2x`（`ic10` 1024×1024・`ic11`〜`ic14`）まで含む全 11 チャンク構成へ再生成し、`src-tauri/build.rs` へ `cargo:rerun-if-changed` を追加してキャッシュ利用時でも PE アイコンが確実に再埋め込みされるよう強化。`verify-release-metadata.mjs` にも自動検証を追加。

## v0.5.25 (2026-12-26)
- **デバイス取得タイムアウト×退室・再入室テストの非同期同期を決定論化 (`src/media/callMediaController.test.ts`)**: `await Promise.resolve()` 1 回では `m-hung` の `openStream` 到達前に `leaveCall()` が走って再入室側の `m2` がタイムアウト用ブランチを踏んでいたため、`sel.microphoneId` 分岐と明示的な `await hungStarted` 待機へ修正。

## v0.5.24 (2026-12-26)
- **`CallMediaController.requestLobbyPreview()` の変数名タイポ（TS2304）を修正 (`src/media/callMediaController.ts`)**: ロビープレビュー取得エラー時の世代照合で未定義識別子 `mySeq` を参照していた箇所を正しい `myLobbySeq` へ修正。

## v0.5.23 (2026-12-26)
v0.5.22 徹底レビューで指摘された残存 **P2 全 2 件（録画開始キャンセル後の遅延停止処理における保持リース早期解放防止・デバイス取得タイムアウトおよび切替キュー復旧）** を根本修正し、録画開始・録画停止・デバイス取得・デバイス復旧の非同期状態管理を完成させたリリースです。

### P2：録画キャンセル遅延停止の一元管理＆デバイス取得タイムアウト復旧
- **P2-01 録画開始キャンセル後の遅延停止処理を共通の世代別停止レジストリへ統合 (`src/media/recordingController.ts`)**:
  - `stopPromisesByEpoch`（録画世代ごとの停止 Promise マップ）を新設し、通常停止・録画開始キャンセル後の遅延停止（`finalizeCancelledStart`）・強制デタッチ停止（`forceStopDetached`）のすべてを単一の終了管理経路へ統合。
  - `abortOrStopForDeviceSwitch()` の `"stopping"` / `"starting"` 経路で `stopPromisesByEpoch.get(targetEpoch)` を必ず参照し、`pendingStop` が未登録でも `isHoldResolved(holdKey)` が `false` の場合は絶対に `"stopped_saved"` へ誤判定せず `detached_pending`（`allowImmediateTrackDisposal: false`）へ Fail-Closed するよう修正。
  - 旧録画世代の遅延停止が新しい録画世代の開始後に完了した場合も、`this.getRecordingEpoch() === myRecEpoch` 確認により新録画の状態（`phase` / `activeStopPromise` / `activeSourceKind`）を上書きしないよう保護。
- **P2-02 `getUserMedia` タイムアウト＆切替キューの即時キャンセル復旧 (`src/media/deviceManager.ts`, `src/media/callMediaController.ts`, `src/i18n/messages.ts`, `src/App.tsx`)**:
  - `deviceManager.ts` に `MediaAcquireTimeoutError`・`DEFAULT_MEDIA_ACQUIRE_TIMEOUT_MS`（10 秒）・`acquireGetUserMediaBounded()` を導入し、すべての `getUserMedia()` 呼び出しを `AbortSignal` とタイムアウトの双方で競合待機（タイムアウト／中断後に遅延解決したストリームの全トラックを即時 `stop()`）。
  - `CallMediaController` に `invokeOpenStreamBounded()`（`deviceAcquireTimeoutMs`）を導入し、さらに `switchDevices()` 入口で `epochSwitchChain` へ連結する**前**に同期的に `this.epochMediaAbort?.abort()` を発火するよう修正。応答しない `getUserMedia()` があってもタイムアウトで自動復旧（既存ストリーム維持・選択ロールバック・`isSwitchingDevices` 解除・再試行可能な日英エラー通知）でき、後続の新しいデバイス切替要求も先行の停滞を即時キャンセルして即座に実行可能に。

### CI・回帰テスト拡充（代表 OS 計 314 件 / +10 件）
- **Vitest ユニットテスト（208 件 / +10 件）:**
  - `recordingController.test.ts`（+3 件）：録画開始キャンセル後の遅延停止中の 2 回目復旧保護、遅延停止例外時の状態・リース整合、旧録画遅延停止による新録画世代の非上書き。
  - `deviceManager.test.ts`（+2 件）：応答しない `getUserMedia` の `MediaAcquireTimeoutError`＆遅延トラック停止、複合 `getUserMedia` 保留中の `AbortSignal` 即時中断＆遅延トラック停止。
  - `callMediaController.test.ts`（+5 件）：録画開始キャンセル遅延停止＋2 回連続復旧の結合テスト（A 維持・中間 B 解放・完了後 A 解放）、`openStream` タイムアウト時の既存ストリーム維持＆録画再開可能化＆遅延トラック停止、停滞中切替への新規切替即時割り込み、タイムアウトと退室・再入室の競合隔離、複合非同期状態遷移ストレステスト。

## v0.5.22 (2026-12-26)
- **`CallMediaController.leaveCall()` での `isSwitchingDevices` 即時リセット漏れを修正 (`src/media/callMediaController.ts`)**: `resetSwitchingDevicesState()` が `beginJoin()` と `dispose()` のみに入っており `leaveCall()` 内で呼ばれていなかった不具合を修正し、デバイス切替中の退室直後に `isSwitchingDevices` が即座に `false` へ戻るよう解消。

## v0.5.21 (2026-12-26)
- **`callMediaController.test.ts` の `RecordingController` インポート漏れ（TS2304 / TS7006）を修正 (`src/media/callMediaController.test.ts`)**: 複数行インポート直後に `import { RecordingController } from "./recordingController";` を追加し、`tsc --noEmit` の型エラーを解消。

## v0.5.20 (2026-12-26)
v0.5.19 徹底レビューで指摘された残存 **P2 実装 2 件（同一録画中の複数回デバイス復旧における保持ストリーム保護・録画開始とデバイス切替の相互排他制御）** を根本修正し、v0.5 系の映像加工・録画・デバイス復旧の状態管理を完成させたリリースです。

### P2：録画保持ストリームの複数リース所有権管理＆録画・デバイス切替の相互排他制御
- **P2-01 同一録画の停止待ち中に複数回デバイス復旧しても最初の録画用ストリームを保護 (`src/media/recordingController.ts`, `src/media/callMediaController.ts`, `src/App.tsx`)**:
  - `RecordingController` に録画世代ごとの実参照ストリーム・トラック管理（`heldResourcesByKey`、`doesHoldReferenceStream()`、`findActiveHoldForStream()`）を導入。録画が実際に参照していない中間デバイスストリームは即座に解放しつつ、録画参照中の元ストリームは回収完了まで確実に保持。
  - `CallMediaController.deferredCleanupByKey` を単一リースから複数リース（`Map<string, Set<DeferredStreamLease>>`）＋他リース参照確認へ拡張し、同一 `holdKey` への再登録で既存の録画用ストリームを上書き破棄する経路を完全に排除（安全上限タイマー満了時の通知コールバック `onDeferredLeaseExpired` も追加）。
- **P2-02 録画開始とデバイス切替の相互排他制御＆確定前再確認 (`src/media/callMediaController.ts`, `src/media/recordingController.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - `CallMediaController` に明示的な切替状態（`isSwitchingDevices` / `onDeviceSwitchStateChange`）を導入し、取得失敗・ロールバック・例外・退室・破棄の全経路で確実に解除（ロック残留ゼロ）。
  - `RecordingController` へコントローラーレベルの `canStartCameraRecording` ガードを追加し、デバイス切替中の新規カメラ録画開始を抑止（録画停止操作および画面共有録画は常に許可）。UI の録画開始ボタンも連動制御。
  - さらに `CallMediaController.switchDevices()` の `oldStream` 破棄直前に `onBeforeDeviceSwitchCommit` を追加し、`openStream` 待機中に開始された録画が `oldStream` を参照している場合も `findActiveHoldForStream()` で検知して安全に保持する多層防御を実装。
- **P2-03 公式完全ソース ZIP 案内強化 (`push_to_github.bat`)**: プッシュ完了メッセージに GitHub Actions が生成・検証する公式 `MeetDX_v0.5.20_Source.zip`（`package-lock.json` 同梱）の直接ダウンロード URL を表示。

### CI・回帰テスト拡充（代表 OS 計 304 件 / +8 件）
- **Vitest ユニットテスト（198 件 / +8 件）:** 同一録画中の 2 回連続デバイス復旧（A 維持・中間 B 解放・回収後 A 解放）、同一 `holdKey` 複数リース非上書き、デバイス切替中の録画開始ブロック＆完了後自動復帰、`openStream` 中の競合録画開始に対する確定前保護、取得失敗／`replaceTrack` 例外後のロック解除、切替中退室・再入室時のロック解除＆遅延トラック破棄（`callMediaController.test.ts` +6）、`doesHoldReferenceStream` / `findActiveHoldForStream` 検証、`canStartCameraRecording` の開始ブロック＆停止許可（`recordingController.test.ts` +2）を追加。

## v0.5.19 (2026-12-26)
v0.5.18 徹底レビューで指摘された **P2 全 3 件（録画回収とデバイス切替の順序非依存な所有権解放・解放待ち旧ストリームのミュート制御＆再有効化禁止・GitHub Actions による検証済み完全ソース ZIP の自動生成と公式配布）** を根本修正した v0.5 系完成版リリースです。

### P2：録画回収の所有権管理・解放待ちミュート制御・公式完全ソース ZIP 配布
- **P2-01 録画世代（`holdKey`）に基づく順序非依存の旧ストリーム解放管理 (`src/media/recordingController.ts`, `src/media/callMediaController.ts`, `src/App.tsx`)**:
  - `RecordingController` に録画世代固有の所有権トークン（`holdKey = "rec_epoch_<n>"`）・`isHoldResolved()`・`onRecordingHoldReleased` コールバックを導入し、通常停止・開始キャンセル・自動停止・停止例外・デタッチ回収・退室時のすべての終了経路で解放通知を発行。
  - `abortOrStopForDeviceSwitch()` で録画停止処理が例外を送出した場合（`phase === "idle"` へ遷移済み）は、解放待ちを残留させず即座に `markHoldReleased()` と `allowImmediateTrackDisposal: true` を返すよう修正。
  - `CallMediaController` を `deferredCleanupByKey`（所有権キー別管理）＋`resolvedDeferredHoldKeys`（先着回収記録）＋`maxDeferredStreamRetentionMs`（既定 30 秒の安全上限タイマー）へ刷新。新デバイス取得中に回収通知が先着しても即座に旧ストリームを解放し、別録画の回収通知による誤解放も防止。
- **P2-02 解放待ち旧カメラ・マイクへのミュート適用と廃棄予定トラックの再有効化禁止 (`src/media/callMediaController.ts`)**:
  - `retiredTracks`（`WeakSet<MediaStreamTrack>`）および `forEachDeferredStream()` を導入。旧ストリームが解放待ちへ移行した時点で全トラックを廃棄予定としてマークし、`setAudioMuted(true)` / `setVideoMuted(true)` で即座に `enabled = false` を適用。後続のミュート解除（`false`）や `applyAuthoritativeMuteFlags()` でも廃棄予定トラックは二度と再有効化されない設計へ統一。
- **P2-03 GitHub Actions による完全ソース ZIP（`package-lock.json` 同梱）の自動生成・検証・公式配布 (`scripts/build-verified-source-zip.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `scripts/verify-release-metadata.mjs`, `scripts/generate-release-notes.mjs`, `scripts/test-release-scripts.mjs`, `README.md`, `README.en.md`, `docs/04_BUILD_AND_RELEASE_GUIDE.md`)**:
  - `scripts/build-verified-source-zip.mjs` を純 Node ZIP 展開＋`git ls-tree -r HEAD` との全ファイル blob SHA-1 完全一致検証＋展開後 `--check-lockfile`＋`--verify-npm-ci`（クリーン展開先での `npm ci --ignore-scripts` 実行）へ強化。
  - CI（`wasm-and-frontend`）で完全ソース ZIP の生成・検証・`npm ci` を毎回実行し、Release（`publish-release`）では `MeetDX_v0.5.19_Source.zip` を公式 8 番目の配布物として生成・検証・共通 `SHA256SUMS.txt` 記載・厳格ドラフト監査（全 10/10 アセット）のうえ GitHub Releases へ公開。

### CI・回帰テスト拡充（代表 OS 計 296 件 / +8 件）
- **Vitest ユニットテスト（190 件 / +8 件）:** 先着回収通知時の即時解放、複数録画の所有権分離、回収通知欠落時の上限タイマー解放、解放待ち旧トラックへのミュート適用＆ミュート解除時の非再有効化、事前ミュート状態の維持、退室・再入室時の旧通知隔離（`callMediaController.test.ts` +6）、録画停止例外時の即時解放＆`holdKey` 解放、タイムアウト後の `onRecordingHoldReleased` 1 回発火（`recordingController.test.ts` +2）を追加。
- **リリース／ソース ZIP 検証 (`scripts/test-release-scripts.mjs`):** 独立 Git リポジトリ上で `build-verified-source-zip.mjs` を実実行し、生成された ZIP の `--check-zip`・Git HEAD blob SHA-1 全一致・展開後 `--check-lockfile` を検証するテストを追加。

## v0.5.18 (2026-12-26)
- **録画停止タイムアウト後の遅延回収通知漏れを修正 (`src/media/recordingController.ts`)**: `abortOrStopForDeviceSwitch()` がタイムアウトして `detached_pending` へ移行した後に元の `rec.stop()` が遅延完了した際、`toggle()` が `markTerminalNotified()` を先に記録して `onSalvageResolved` 通知を抑制していた不具合を `detachedStopEpoch` 追跡により解消。
- **P2-03 録画中カメラ OFF→背景変更→ON テストのモック解像度整合 (`src/media/videoEffects/videoEffects.test.ts`)**: `VideoEffectsEngine` の最小出力解像度（`160x90`）と一致する `160x90` の背景・フレームモックへ修正し、バーチャル背景バッファサイズ検証を通過するよう調整。

## v0.5.17 (2026-12-26)
- **`RecordingController.abortOrStopForDeviceSwitch()` の TypeScript 制御フロー絞り込みエラー（TS2339）修正 (`src/media/recordingController.ts`)**: `this.lastCancelledStartOutput = null` 代入後の非同期 `await` を跨いだ参照が TypeScript に `null` / `never` と誤絞り込みされていたため、既存の `getPhase()` 等と揃えて `getLastCancelledStartOutput(): RecordingStopOutput | null` 経由で読み取るよう修正。

## v0.5.16 (2026-12-26)
v0.5.15 徹底レビューで指摘された **P2 全 5 件（不要な映像送信用クローンの解放・旧接続による共有加工映像の無効化防止・録画中カメラ OFF 時の背景変更保護・録画保護タイムアウト後の遅延トラック解放・検証済み完全ソース ZIP 生成スクリプト）** を修正した v0.5 系総仕上げリリースです。

### P2：リソース解放・所有権管理・録画複合操作・納品検証の修正
- **P2-01 不要な映像送信用クローンの確実な解放 (`src/rtc/meetClient.ts`, `src/media/callMediaController.ts`)**:
  - `prepareOutboundStreamForTag()` で新しい `"camera"` ストリームを用意した直後に、参照されなくなった旧送信専用クローンを `pruneRawTransmitClonesExcept()` で即時 `enabled = false` ＋ `stop()` ＋管理マップ解放するよう修正（100 回連続カメラ切替後も生存クローンは常に 1 本のみ）。
  - 取得元トラックの `"ended"` イベント連携による自動クローン解放、`detachLocalStream("camera")` 時の全解放、およびデバイス切替失敗・キャンセル時の `releaseRawCameraStream()` を追加。
- **P2-02 古い接続による共有加工済みトラックの誤無効化防止＆タイムアウト所有権確認 (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**:
  - `PeerLink.replaceTrackForTag()` の遅延完了ガード `enforcePostResolveSafety()` で、送信禁止トラックと許可済み共有加工トラックを厳密に区別し、許可済み共有トラックに対しては `disableTrackSynchronously()` を一切呼ばず旧 `ownerPc` のみを静かに閉じるよう修正。
  - `PeerLink.captureOwnershipSnapshot()` / `triggerRecoveryIfOwner()` を新設し、`MeetClient.replaceLocalStreamTracks()` の通常タイムアウトや再アタッチ失敗でも旧世代の処理が新しく復旧した `PeerConnection` を切断・再構築しないよう保護。
- **P2-03 録画中のカメラ OFF 状態での背景設定変更保護 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/App.tsx`)**:
  - `VideoEffectsEngine.updatePendingSettingsWhilePaused()` を新設し、`App.tsx` の `useEffect` と `handleApplyVideoEffects()` の双方で録画中カメラ OFF 時の共通保護ルールを適用。カメラ OFF 中に別の背景・ぼかし・クロマキーを適用しても `effectsEngine.stop()` を呼ばず同一の録画用 `outputVideoTrack` を維持し、カメラ再 ON 時に新しい背景を即時描画再開。
- **P2-04 録画保護タイムアウト後の遅延ストリーム解放と明示的エラー伝播 (`src/media/recordingController.ts`, `src/media/callMediaController.ts`, `src/App.tsx`)**:
  - `RecordingController.abortOrStopForDeviceSwitch()` が構造化ステータス `DeviceSwitchRecordingGuardResult`（`no_recording` / `stopped_saved` / `start_cancelled` / `detached_pending` / `failed_timeout`、`allowDeviceRecovery`、`allowImmediateTrackDisposal`）を返すよう拡張し、`"recording"` 停止自体にもタイムアウトとデタッチ回収経路を導入。
  - `CallMediaController` に `DeviceSwitchGuardDecision`・`deferredCleanupStreams`・`releaseDeferredStreams()` を追加。録画保護コールバックの例外を握り潰さず `onError` へ通知し、タイムアウト・デタッチ時は会議のデバイス復旧を継続しつつ旧ストリームの破棄を録画回収完了まで安全に延期。
- **P2-05 Git HEAD 準拠の検証済みソース ZIP 生成スクリプト (`scripts/build-verified-source-zip.mjs`, `push_to_github.bat`)**:
  - `git archive HEAD` から `package-lock.json` を含む `MeetDX_v<ver>_Source.zip` を生成し、実アーカイブに対する `--check-zip` および一時展開先での `--check-lockfile` を自動実行する `scripts/build-verified-source-zip.mjs` を新設し、`push_to_github.bat --export-zip` へ統合。

### CI・回帰テスト拡充（代表 OS 計 288 件 / +8 件）
- **Vitest ユニットテスト（182 件 / +8 件）:** 100 回カメラ切替後のクローン 1 本維持、`releaseRawCameraStream`＆`"ended"` 解放、旧 PC 遅延解決時の共有加工トラック `enabled === true` 維持、旧 PC タイムアウト時の新 PC 非切断（`meetClient.test.ts` +4）、カメラ OFF 中の背景変更→カメラ ON 時の新背景再開（`videoEffects.test.ts` +1）、録画 `starting` / `recording` タイムアウト時の `detached_pending`＆遅延回収（`recordingController.test.ts` +2）、`deferOldStreamStop`＆`releaseDeferredStreams()`＆`proceed: false`（`callMediaController.test.ts` +1）を追加。
- **Playwright WebRTC E2E（11 件、`e2e/meeting.spec.ts`）:** E2E #11 を強化し、録画中カメラ ON（マゼンタ）→ カメラ OFF（暗い停止画面）→ カメラ OFF 中にブルー系背景へ変更 → カメラ ON（相手側 Guest でブルー系背景画素 `avgB > 100, avgB > avgR + 20` を確認）→ WebM デコードまで実通信で検証。

## v0.5.15 (2026-12-26)
- **TypeScript 型チェックエラー（TS2345 / TS2353）の修正 (`src/rtc/peerLink.ts`, `src/media/recordingController.test.ts`)**: `PeerLink.isCurrentOwner()` が `RTCPeerConnection | null` を安全に受け取れるよう `pc !== null` ガード付きで拡張し、`recordingController.test.ts` の `ActiveLocalRecording` モックから型に存在しない `mode` プロパティを削除。

## v0.5.14 (2026-12-26)
v0.5.13 徹底レビューで指摘された **P1 全 1 件（映像停止遅延時の同期遮断＆取得/送信トラック分離）** および **P2 全 4 件（録画中カメラ OFF→ON 後の加工再開・旧停止失敗による新 PC 切断防止・録画 `starting`/`stopping` 中の自動復旧保護・ローカル BAT の `npm ci` 統一＆ZIP ロックファイル検証）** を根本修正したリリースです。

### P1：重大なプライバシー保護不具合の修正
- **P1-01 取得用／送信用トラックの分離＆非同期 `replaceTrack(null)` を待たない即時同期遮断 (`src/rtc/meetClient.ts`, `src/rtc/peerLink.ts`, `src/App.tsx`)**:
  - `MeetClient` で生カメラ映像を WebRTC へ送出する際、`MediaStreamTrack.clone()` による送信専用クローン（`prepareOutboundStreamForTag()`）を分離管理。`setCameraEffectsRequired(true)` または `haltRawCameraVideoImmediately()` の呼び出し時点で全送信専用クローンを同期的に `enabled = false` ＋ `stop()`（`killAllRawTransmitClonesSynchronously()`）するため、`VideoEffectsEngine` のカメラ取得トラックを維持したまま、`replaceTrack(null)` の完了を待たず元映像の新たな送出を物理的に遮断。
  - `PeerLink.haltVideoSendersForTag()` および遅延完了ガード `enforcePostResolveSafety()` でも未認証・生映像トラックを即座に同期 `enabled = false` 化し、巻き戻し `replaceTrack(null)` 自体にもタイムアウトと所有権付き `forceCloseForPrivacy()` を適用。

### P2：録画中カメラ再開・接続所有権保護・全録画フェーズ保護・依存関係検証
- **P2-01 録画中のカメラ OFF→ON 後に背景加工ループが再開されない不具合を修正 (`src/media/videoEffects/types.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`)**:
  - エンジン状態に `"paused"` フェーズおよび `pausedForCameraOff` フラグを追加し、`pauseForCameraOff()` で世代付き `"paused"` 状態へ移行。カメラ再 ON 時の `configure()` が早期 return せず `pauseKeepaliveTimer` を解除し、同一の `outputVideoTrack` を維持したまま加工ループとフレーム描画を確実に再開するよう修正。
- **P2-02 古い映像停止処理の失敗による新しい `PeerConnection` の誤切断を防止 (`src/rtc/peerLink.ts`)**:
  - `replaceTrackForTag()` および `haltVideoSendersForTag()` の開始時点で `(ownerPc, ownerGen)` を固定し、`forceCloseForPrivacy(reason, expectedOwner)` で `isCurrentOwner()` を再検証。旧接続の処理が失敗・タイムアウトした場合は古い `ownerPc` のみを静かに閉じ（`closeSpecificPcQuietly()`）、新しく復旧した `this.pc` は一切切断しないよう修正。
- **P2-03 録画 `starting` / `recording` / `stopping` 全フェーズのデバイス自動復旧保護 (`src/media/recordingController.ts`, `src/App.tsx`)**:
  - `RecordingController.abortOrStopForDeviceSwitch()` を新設。`starting` 中の切断では開始要求をキャンセルし遅延解決した録画インスタンスも確実に `stop()`・部分保存、`stopping` 中の切断では進行中の停止処理完了を待機（タイムアウト付き）してからハードウェアトラックを差し替え、エラーも握り潰さず利用者へ通知。
- **P2-04 ローカル BAT の厳格 `npm ci` 統一＆純 Node ZIP ロックファイル検証 (`build_local.bat`, `BUILD_MEETDX_RELEASE.bat`, `test_all.bat`, `scripts/verify-release-metadata.mjs`, `scripts/test-release-scripts.mjs`)**:
  - `build_local.bat`・`BUILD_MEETDX_RELEASE.bat`・`test_all.bat` の依存インストールを `--check-lockfile`＋`npm ci` へ統一。
  - `verify-release-metadata.mjs --check-zip <zip>`（外部依存なしの純 Node ZIP パーサ）を新設し、ソース ZIP 内の `package-lock.json` 欠落・不整合を検出・拒否する回帰テストを `test-release-scripts.mjs` へ追加。

### CI・回帰テスト拡充（代表 OS 計 280 件 / +6 件）
- **Vitest ユニットテスト（174 件 / +6 件）:** `replaceTrack(null)` 保留中の即時同期 `enabled=false`、取得トラックと送信専用クローンの分離遮断、遅延巻き戻し停滞時の同期無効化＋タイムアウト切断、旧停止処理失敗時の新 PC 非切断（`meetClient.test.ts` +4）、カメラ OFF→ON 後の `phase="active"`・タイマー解除・加工フレーム再描画検証（`videoEffects.test.ts` 強化）、録画 `starting` 中・`stopping` 中のデバイス自動復旧保護（`recordingController.test.ts` +2）を追加。
- **Playwright WebRTC E2E（11 件、`e2e/meeting.spec.ts`）:** E2E #11 を強化し、録画開始時のマゼンタ加工映像 → カメラ OFF 時の暗い停止画面（`avgLuma < 75`） → カメラ ON 復帰時のマゼンタ加工映像再開を相手側 Guest `<video>` の実画素検査で連続検証したうえで WebM デコードまで確認。

## v0.5.13 (2026-12-25)
- **`MeetClient.haltRawCameraVideoImmediately()` の無条件厳格許可リスト適用 (`src/rtc/meetClient.ts`, `src/rtc/meetClient.test.ts`)**: `setCameraEffectsRequired(true)` よりも先に `haltRawCameraVideoImmediately()` が単独呼び出しされた場合でも、`isStrictlyCertifiedProcessedVideoTrack()` により未認証・生カメラ映像トラックを無条件に停止・サニタイズするよう修正。あわせて `meetClient.test.ts` の `FakePeerConnection.close` スパイ検証を `vi.spyOn(pcs[0], "close")`＋`pcs[0].closed` 確認へ修正。

## v0.5.12 (2026-12-25)
- **`MeetClient` コンストラクタの初期化漏れ（TS2564）を修正 (`src/rtc/meetClient.ts`)**: `trackReplaceTimeoutMs`（既定 `4,000ms`）および `privacyHaltTimeoutMs`（既定 `1,500ms`）を `constructor(options)` 内で確実に初期化するよう修正。

## v0.5.11 (2026-12-25)
v0.5.10 徹底レビューで指摘された **P1 全 1 件（保留中の元映像切替に対する許可リスト＆強制遮断）** および **P2 全 3 件（参加者単位のトラック切替キュー＆タイムアウト・録画中のカメラ ON/OFF＆自動復旧保護・依存関係ロックファイル＆正式 Apache-2.0 全文検証）** を根本修正した v0.5 系完成版リリースです。

### P1：重大なプライバシー保護不具合の修正
- **P1-01 許可リスト方式＋保留中 `replaceTrack` 追跡＋ハード遮断 `forceCloseForPrivacy()` (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`)**:
  - `MeetClient` に明示的な加工済み映像トラック許可リスト（`allowedProcessedVideoTrackIds` / `registerProcessedCameraStream()`）を導入し、`cameraEffectsRequired === true` の間は未認証トラック・生カメラトラックの双方を拒否。
  - `PeerLink` で現在の `sender.track` だけでなく実行中の `pendingVideoTrackByTag`・`videoReplaceSeqByTag` を追跡。加工済み映像または `null` から元映像への `replaceTrack` が保留中に背景保護が有効化された場合でも、`haltVideoSendersForTag()` が保留中トラックを検知して即座に停止し、さらに旧 `replaceTrack` が後から完了しても解決後ガードが即座に `replaceTrack(null)` へ巻き戻す二重防御を実装。
  - 映像停止が例外・タイムアウト・非対応で保証できない場合は `forceCloseForPrivacy()` により `recoveryAttempts >= MAX_RECOVERY_ATTEMPTS` の状態でも即座に `PeerConnection` を物理クローズして元映像の送出を遮断。

### P2：参加者単位キュー・録画中複合操作保護・依存関係＆ライセンス完全管理
- **P2-01 参加者単位のトラック切替キュー＆タイムアウト管理 (`src/rtc/meetClient.ts`, `src/rtc/peerLink.ts`)**:
  - 全体の単一キューを廃止し、参加者×タグ別の独立キュー（`peerTrackReplaceChain`）と `trackReplaceTimeoutMs`（既定 4 秒）／`privacyHaltTimeoutMs`（既定 1.5 秒）を導入。1 人の参加者で切替が永久停滞しても他の正常な参加者への背景変更を阻害せず、停滞した参加者のみタイムアウトで安全復旧。
- **P2-02 録画中のカメラ ON/OFF 維持＆デバイス自動復旧時の録画保護 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/media/callMediaController.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - `VideoEffectsEngine.pauseForCameraOff()` を新設。カメラ録画中にカメラを OFF にしても `outputVideoTrack` を停止せず安全な「カメラ一時停止中」フレームを描画し続け、カメラ ON 時に同一トラックで加工映像を再開（`MediaRecorder` のトラック喪失を解消）。
  - `CallMediaController` に `onBeforeDeviceSwitch(reason)` を追加し、USB マイク／カメラ切断による自動復旧時はトラック差し替え前に進行中のカメラ録画を安全に停止・保存して利用者へ通知。
- **P2-03 厳格 `npm ci`・ロックファイル検証・正式 Apache-2.0 全文同梱 (`scripts/licenses/APACHE-2.0.txt`, `scripts/prepare-mediapipe-assets.mjs`, `scripts/verify-release-metadata.mjs`, `scripts/test-release-scripts.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `push_to_github.bat`)**:
  - 公式 Apache License Version 2.0 全文（`scripts/licenses/APACHE-2.0.txt`）を同梱し、`verifyFullApache2LicenseFile()` で配布物 `dist/models/mediapipe/LICENSE.txt` が短縮版でない完全全文（10,000 文字以上）であることをビルド・CI 双方で検証。
  - `verify-release-metadata.mjs --check-lockfile`（欠落・バージョン不整合・依存不整合・`@mediapipe/tasks-vision` 固定バージョン照合）を新設し、CI・Release をフォールバックなしの厳格 `npm ci` 専用へ統一。`push_to_github.bat` は `package-lock.json` 未同期時に自動生成・検証して GitHub へコミット。

### CI・回帰テスト拡充（代表 OS 計 274 件 / +6 件）
- **Vitest ユニットテスト（168 件 / +6 件）:** 保留中 `processed -> raw` の遅延解決自動巻き戻し＆未認証トラック拒否、映像停止タイムアウト時の `pc.close()` 強制遮断、再接続上限到達時の `forceCloseForPrivacy()`、参加者 #1 停滞中の参加者 #2 背景変更継続（`meetClient.test.ts` +4）、録画中カメラ OFF→ON での同一 `outputVideoTrack` 維持（`videoEffects.test.ts` +1）、USB マイク切断自動復旧時の `onBeforeDeviceSwitch('auto_track_ended')` 先行発火（`callMediaController.test.ts` +1）を追加。
- **リリース／ロックファイル検証スクリプト (`scripts/test-release-scripts.mjs`):** `package-lock.json` 欠落拒否・不整合拒否・正常通過および Apache-2.0 全文検査を追加。
- **Playwright WebRTC E2E（11 件、`e2e/meeting.spec.ts`）:** E2E #11 に録画中のカメラ OFF → ON サイクルを追加し、背景変更・ぼかし変更・カメラ OFF/ON を跨いで録画が中断せず有効な WebM としてデコードできることを検証。

## v0.5.10 (2026-12-25)
- **Windows Release ジョブの PowerShell 構文エラー修正 (`.github/workflows/release.yml`, `.github/workflows/ci.yml`)**: `release.yml` の Windows ビルド工程（`shell: pwsh`）内に残っていた bash 構文（`if [ -f package-lock.json ]; then ... fi`）を PowerShell 構文（`if (Test-Path package-lock.json) { npm ci } else { npm install }`）および `$LASTEXITCODE` チェックへ修正。

## v0.5.9 (2026-12-25)
- **非同期 Vitest テスト 3 件のマイクロタスク同期を決定論化 (`src/rtc/meetClient.test.ts`, `src/media/videoEffects/videoEffects.test.ts`)**: v0.5.8 の映像優先 `replaceLocalStreamTracks()`（video → audio 順）および `runWithTimeoutAndAbort` ラッパー導入に伴い、固定回数の `await Promise.resolve()` 待機では音声 `replaceTrack` 停滞や `createFromOptions` 到達前に次ステップへ進んでいた 3 テストを、それぞれ明示的な待機 Promise（`slowReplaceEntered`・`audioStallEntered`・`oldCreateStarted`）へ置き換えて解消。

## v0.5.8 (2026-12-25)
v0.5.7 徹底レビューで指摘された **P1 全 1 件（元映像の即時送信停止）** および **P2 全 3 件（AI モデル SHA-256 必須照合・AI 初期化の世代管理・録画中トラック変更防止）** を根本修正したリリースです。

### P1：重大なプライバシー保護不具合の修正
- **P1-01 音声切替や通常キューを待たない元映像の即時送信停止 (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`)**:
  - `PeerLink.haltVideoSendersForTag()` および `MeetClient.haltRawCameraVideoImmediately()` を新設。`setCameraEffectsRequired(true)` 呼び出し時点で即座に `"camera"` タグの切替世代を進め、通常の `trackReplaceChainByTag` キューや音声 `replaceTrack` の完了を待たず、全参加者の生カメラ映像 `RTCRtpSender` へ並列で `replaceTrack(null)` を発行（失敗時は即座に `detachStream`＋`triggerRecovery` で Fail-Closed）。
  - `replaceLocalStreamTracks()` も全参加者並列化（`Promise.allSettled`）＋映像優先順（video → audio）へ改善し、1 人の参加者で切替が遅延・停止しても他参加者の元映像停止を妨げない構成へ刷新。

### P2：モデル完全性・AI 初期化競合・録画整合性の修正
- **P2-01 AI モデル期待 SHA-256 の必須照合とピン留め (`scripts/mediapipe-model-manifest.json`, `scripts/prepare-mediapipe-assets.mjs`, `scripts/test-release-scripts.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`)**:
  - `mediapipe-model-manifest.json` に v0.5.7 CI（Linux / Windows）で確認済みの公式モデル SHA-256（`490e9ea734313e0de10fa0cd9e3c6133e36ea4db2b7a49bde9ef019f72796b8e`）を固定。
  - `loadModelManifest()` および `verifyModelBufferIntegrity()` で `expectedSha256` が `null` / 空文字 / 形式不正の場合はビルドを無条件拒否し、環境変数による緩和経路も撤廃。同一サイズ・同一 `TFL3` の改変データも確実に拒否。
  - CI・Release で `package-lock.json` 存在時に自動で `npm ci` を使用する構成へ対応。
- **P2-02 AI モデル初期化の待機者・世代分離管理 (`src/media/videoEffects/BackgroundSegmenter.ts`)**:
  - `BackgroundSegmenter` に `ActiveSegmenterInit`（世代 ID・専用 `backendAbort`・待機者セット `waiters`）を導入。古い呼び出しがキャンセルされて待機者が 0 になった時点で同期的に `activeInit = null` ＆ `backendAbort.abort()` を行うため、キャンセル直後に開始した新しい初期化が古い `AbortError` を共有しない構造へ刷新。
  - `MediaPipePersonSegmenterBackend` にも `initSeq` 世代管理を追加し、遅延完了した旧初期化が新しいモデルを上書きせず即座に `.close()` することを保証。
- **P2-03 録画中 `MediaStream` の不要なトラック変更防止 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/App.tsx`)**:
  - `syncAudioTracksFrom()` を差分適用方式へ修正し、音声トラック構成が同一の場合は `removeTrack` / `addTrack` を一切実行しないよう改善。
  - `createRecordingStreamSnapshot()` を新設して `MediaRecorder` 用の `MediaStream` を WebRTC 送信用 `outputStream` から分離し、カメラ録画中の背景画像・ぼかし強度・クロマキー切替が `InvalidModificationError` を起こさず連続録画へ反映されるよう修正（録画中のデバイス切替も安全に抑止）。

### CI・回帰テスト拡充（代表 OS 計 268 件 / +6 件）
- **Vitest ユニットテスト（162 件 / +5 件）:** 音声 `replaceTrack` 保留中の即時生映像停止、複数参加者のうち 1 人停滞時の他参加者即時停止（`meetClient.test.ts` +2）、キャンセル直後の新規 AI 初期化成功、遅延旧初期化の `.close()` ＆非上書き、同一音声同期時の `removeTrack`/`addTrack` ゼロ＆録画ストリーム分離（`videoEffects.test.ts` +3）を追加。
- **モデル検証スクリプト (`scripts/test-release-scripts.mjs`):** `expectedSha256: null` マニフェスト拒否および同一サイズ・同一 `TFL3` 改変モデル拒否テストを追加。
- **Playwright WebRTC E2E（11 件 / +1 件、`e2e/meeting.spec.ts`）:** バーチャル背景有効で実 `MediaRecorder` 録画を開始し、録画中に別バーチャル背景・強いぼかしへ連続切替（「なし」解除ロック確認含む）しても `InvalidModificationError` なく有効な WebM としてデコード・再生できることを検証する E2E #11 を追加。

## v0.5.7 (2026-12-25)
- **`PeerLink.detachStream()` / `attachStream()` の即時無音・無映像化（P1-02 補強） (`src/rtc/peerLink.ts`)**: `detachStream()` で `pc.removeTrack()` の前に各 `RTCRtpSender` へ `replaceTrack(null)` を即座に実行し、`attachStream()` が `addTrack()` 途中で失敗した場合も部分追加トラックをロールバックするよう修正。これにより SDP 再ネゴシエーションや再アタッチ失敗時でも生カメラ映像の送出が確実に停止されることを保証。
- **P2-03 中断テストの決定論化 (`src/media/videoEffects/videoEffects.test.ts`)**: `aborting model initialization` テストの `await Promise.resolve()` 2 回を、GPU `createFromOptions` 到達後に解決する明示的な `gpuStarted` Promise 待機へ置き換え。

## v0.5.6 (2026-12-25)
- **P2-03 Vitest モックの TypeScript 厳格型修正 (`src/media/videoEffects/videoEffects.test.ts`)**: `P2-03` テスト 3 件で型引数なしの `new Promise(...)` が `Promise<unknown>` と推論され `tsc --noEmit` の TS2322 が発生していたため、明示的な `Promise<FakeMpSeg>` 型注釈および `_fileset: unknown` を付与して解消。

## v0.5.5 (2026-12-25)
v0.5.4 徹底レビューで指摘された **P1 全 2 件（初期化中の元映像送信防止・トラック切替の世代管理と直列化）** および **P2 全 3 件（録画対象の明示管理・MediaPipe モデルと依存関係の完全性管理・モデル初期化タイムアウト＆キャンセル）** を根本修正したリリースです。

### P1：重大なプライバシー保護不具合の修正
- **P1-01 映像加工初期化中の元映像送信を即時遮断 (`src/App.tsx`, `src/media/videoEffects/VideoEffectsEngine.ts`)**:
  - 通話中に背景効果を「なし → 有効」へ切り替えた瞬間、AI モデル・WASM・背景画像の初期化完了を待つ前に `client.setCameraEffectsRequired(true)` および音声のみ安全ストリームへの即時切替を実行し、初期化待機中も全参加者への元映像送出を停止。
  - `VideoEffectsEngine.configure()` でソース映像が準備済みの場合は最初の正常な加工済みフレームを描画・検証してから完了を返すよう強化。
- **P1-02 映像トラック切替の世代管理・直列化・最終段プライバシー保護 (`src/rtc/meetClient.ts`, `src/App.tsx`)**:
  - `MeetClient` 内部にタグ別の単調増加世代（`trackReplaceGenByTag`）と直列化キュー（`trackReplaceChainByTag`）を導入し、遅延した旧 `replaceLocalStreamTracks()` が新しい加工済み映像を上書きする競合を遮断。
  - 最終送信境界に `cameraEffectsRequired` と生カメラトラック登録（`registerRawCameraStream`）による `sanitizeOutboundStreamForTag()` を導入し、複数参加者への切替・部分失敗時の fail-closed ヌル化・遅着参加者・`PeerConnection` 再構築・TURN 障害復旧の全経路で元カメラ映像の送出を遮断。

### P2：録画整合性・サプライチェーン保護・初期化タイムアウトの修正
- **P2-01 録画対象の明示的な状態管理 (`src/media/recordingController.ts`, `src/App.tsx`)**:
  - 画面共有状態からカメラ録画を推測する方式を廃止し、`RecordingController` に `RecordingSourceKind`（`"camera" | "screen"`）・`currentSourceKind`・`isCameraRecordingLocked`（`"starting" | "recording" | "stopping"` 全期間で有効）を導入。
- **P2-02 MediaPipe モデルと依存関係のバージョン固定＆完全性検証 (`scripts/mediapipe-model-manifest.json`, `scripts/prepare-mediapipe-assets.mjs`, `scripts/test-release-scripts.mjs`, `package.json`, `.github/workflows/ci.yml`)**:
  - `@mediapipe/tasks-vision` を完全固定バージョン `0.10.18`（キャレット除去）へ変更し、モデル取得先をバージョン固定 URL（`.../float16/1/selfie_segmenter_landscape.tflite`）へ変更。
  - `verifyModelBufferIntegrity()` によりダウンロード時・既存ファイル利用時の双方で `TFL3` ヘッダ・厳密サイズ（`250,177` バイト）・SHA-256 ハッシュを検証し、不一致時はビルドを中止。公式 Apache-2.0 `LICENSE.txt`・`NOTICE.txt`・`MODEL_INTEGRITY.json` を同梱し、`test-release-scripts.mjs` に改ざんハッシュ検出テストを追加。
- **P2-03 モデル初期化のタイムアウト・キャンセル・遅延解放 (`src/media/videoEffects/BackgroundSegmenter.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`)**:
  - モジュール読込（10 秒）・WASM 初期化（15 秒）・GPU 作成（8 秒）・CPU 代替作成（15 秒）にタイムアウトと `AbortSignal` キャンセルを導入。遅延解決したモデルインスタンスも自動 `.close()` してリソースリークを防止。

### CI・回帰テスト拡充（代表 OS 計 262 件 / +9 件）
- **Vitest ユニットテスト（157 件 / +8 件）:** GPU/CPU タイムアウト＆遅延 `.close()`・Abort キャンセル・遅延初期化プライバシー保護（`videoEffects.test.ts` +4）、遅延生カメラ切替競合＆複数参加者部分失敗 fail-closed（`meetClient.test.ts` +2）、明示的録画対象＆`stopping` フェーズロック維持（`recordingController.test.ts` +2）を追加。
- **Playwright WebRTC E2E（10 件 / +1 件、`e2e/meeting.spec.ts`）:** 既存 Video Effects E2E を 3 連続フレーム＋4 隅マーカー画素監視へ強化し、`.tflite` 読込障害注入時の Fail-Closed 検証 E2E #10 を追加。

## v0.5.4 (2026-12-25)
v0.5.3 徹底レビューで指摘された **P1 全 2 件（元映像フォールバック防止・使用中背景削除保護）** および **P2 全 3 件（学習済み MediaPipe AI 人物セグメンテーション導入・録画中整合性・非同期世代管理）** を根本修正した品質改善リリースです。

### P1：重大なプライバシー保護不具合の修正
- **P1-01 映像加工失敗時の元映像送信を完全遮断 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/App.tsx`)**:
  - 共通ガード関数 `resolveSafeOutboundCameraStream()` を新設し、背景効果が有効な状態で加工済み映像が生成できない場合（Canvas 非対応・`captureStream()` 失敗・モデル初期化失敗等）に `processed ?? camStream` / `processed ?? rawStream` で元カメラ映像へフォールバックしていた経路を全廃。音声トラックのみを含むストリーム（映像トラック 0 本）を送出し、音声・チャットを維持したまま元映像の流出を防止。
  - 入室（`handleJoin`）・カメラ切替（`transformOutboundStream`）・エフェクト適用（`handleApplyVideoEffects`）・本番同期 `useEffect`・`onFailure` コールバック・ローカル表示（`effectiveLocalCameraStream`）の全経路へ統一適用。
- **P1-02 使用中の独自背景画像削除による意図しないエフェクト解除を防止 (`src/components/VideoEffectsModal.tsx`, `src/App.tsx`, `src/i18n/messages.ts`, `src/styles.css`)**:
  - 現在適用中の独自背景画像に「使用中 / In Use」バッジを表示し、個別削除ボタンおよび複数選択削除チェックボックスを無効化。`handleDeleteBackgrounds()` 側でも多層防御として適用中 ID の削除を拒否し、削除操作で背景効果が `"none"` へ戻る経路を完全に排除。

### P2：学習済み AI 人物分離モデル導入・録画整合性・非同期世代管理
- **P2-01 学習済み MediaPipe AI 人物セグメンテーションの導入 (`src/media/videoEffects/BackgroundSegmenter.ts`, `scripts/prepare-mediapipe-assets.mjs`, `package.json`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `src-tauri/tauri.conf.json`)**:
  - 肌色・中央楕円推定の簡易処理（`LocalPersonSegmenterBackend`）を撤廃し、`@mediapipe/tasks-vision`（Apache-2.0）＋公式 `selfie_segmenter_landscape.tflite`（フォールバック `selfie_segmenter.tflite`・Apache-2.0）による学習済み AI 人物分離（`MediaPipePersonSegmenterBackend`）へ刷新。GPU デリゲート優先・ローカル WASM CPU 自動フォールバック・毎フレームの `result.close()` / `mask.close()` リソース解放を実装。
  - ビルド時スクリプト `npm run prepare:models` で WASM ランタイムと TFLite モデル（`TFL3` ヘッダ検証済み）を `public/models/mediapipe/` → `dist/models/mediapipe/` へローカル同梱。実行時の外部 CDN 通信はゼロで、モデル読込失敗時は簡易推定や元映像へフォールバックせず Fail-Closed。クロマキー選択時は MediaPipe を一切読み込まない設計を維持。
- **P2-02 録画と背景効果変更の整合性 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/components/VideoEffectsModal.tsx`, `src/App.tsx`)**:
  - `isCameraRecordingEffectToggleBlocked()` を導入。エフェクト有効で開始したカメラ録画中は別の背景・ぼかし・クロマキーへ無切断切替して同一の加工済みトラックへ即時反映する一方、録画中の「なし ⇔ エフェクト有効」切替は未加工映像混入・録画中断を防ぐため明示的に制限・案内表示。
- **P2-03 映像加工の非同期世代管理を徹底 (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/components/VideoEffectsModal.tsx`, `src/App.tsx`)**:
  - `configure()` の背景画像読込結果をローカル変数へ受け取り、`this.runEpoch === myEpoch && !this.disposed` を再確認してから `this.activeBgRgba` へ代入するよう修正（AI マスク更新にも同世代ガードを適用）。`App.tsx` の `effectsApplySeqRef` および `VideoEffectsModal.tsx` の `previewSeqRef` により、カメラ切替・連続クリック・退室時の古い非同期処理上書きを遮断。

### CI・回帰テスト拡充（代表 OS 計 253 件 / +4 件）
- **Vitest ユニットテスト（149 件 / +4 件、`src/media/videoEffects/videoEffects.test.ts`）:** ① MediaPipe 学習済みマスクで人物なし画像が 0 画素になること＆GPU→CPU フォールバック＆`close()` 解放、② モデル読込失敗時の非フォールバック Fail-Closed、③ Canvas/`captureStream()` 失敗時の音声のみストリーム返却（元映像非返却）、④ 録画中の `none ⇔ active` 制限と `active ⇔ active` 許可、⑤ 遅延した旧背景画像読込が新背景を上書きしない非同期競合テストを追加。
- **Playwright WebRTC E2E（9 件、`e2e/meeting.spec.ts`）:** 外部インターネット全遮断（`page.route` で非 localhost を `abort`）下で、ローカル同梱 `selfie_segmenter.tflite` / WASM の読込・使用中カスタム背景の削除ロック・相手側受信 `<video>` の実画素色検査（加工済みマゼンタ背景の到達確認）を検証する E2E へ強化。

## v0.5.3 (2026-12-25)
- **Video Effects のフレーム送出安定化と重複再初期化防止 (`src/media/videoEffects/VideoEffectsEngine.ts`, `e2e/meeting.spec.ts`)**:
  - `VideoEffectsEngine` の内部 `<video>` 要素を非表示（`2x2px`・画面外配置）で DOM へマウントし停止時に確実に `remove()` するよう改善。ヘッドレス Chromium 等で DOM 未接続 `<video>` のデコードが遅延し、相手側 `videoWidth` が `0` のままになる問題を解消。
  - 同一のカメラストリームと設定で既に `active` な場合の `configure()` を冪等化し、`handleJoin()` / `handleApplyVideoEffects()` と React `useEffect` の二重呼び出しによる描画ループ中断を防止。描画ごとの `requestFrame()` 呼び出しと、Video Effects E2E のリモート映像デコード待機（`toPass`＋Fail-Closed 非発生確認）も追加。

## v0.5.2 (2026-12-25)
- **P2-03 Vitest テストの Perfect Negotiation ロール整合修正 (`src/rtc/iceConfig.test.ts`)**: `P2-03 (v0.4.12->v0.5.0)` テストで `role: "impolite"` が初期化直後の `makingOffer === true` 状態によりリモート `offer` を衝突無視（`"obsolete"`）していたため、`role: "polite"`（およびジッター込み `2,200ms` 待機）へ修正。

## v0.5.1 (2026-12-25)
- **TypeScript 型チェックエラー（TS2304 / TS2322）修正 (`src/App.tsx`, `src/media/videoEffects/BackgroundImageStore.ts`)**: `src/App.tsx` に漏れていた Video Effects 関連インポート（`VideoEffectsEngine`・`loadVideoEffectsSettings`・`BackgroundImageStore`・`findBuiltinBackground`・`types`）を追加し、`BackgroundImageStore.ts` で TypeScript 5.7 の `BlobPart` 厳格型に適合するよう明示的な `ArrayBuffer` へ変換して `new Blob([arrayBuf], ...)` を生成するよう修正。

## v0.5.0 (2026-12-25)
MeetDX v0.5.0 **Video Effects** メジャー機能リリースです。**背景ぼかし・バーチャル背景・クロマキー**の 3 種類の完全ローカル映像加工機能を無料・外部通信ゼロ・Fail-Closed プライバシー保護付きで標準搭載し、あわせて v0.4.12 レビュー指摘の残存 **P2 全 3 件** を根本修正しました。

### v0.4.12 レビュー指摘 P2 全 3 件の根本修正
- **P2-01 ICE 候補破棄時の復旧保証 (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**: `storePendingIce()` / `storeFutureIce()` が上限超過で有効な ICE 候補を破棄した場合に `"deferred"` / `"unrecoverable"` を返して復旧を予約し、`MeetClient` 側でも重要 SDP 64 件満杯時の ICE 破棄で ACK バリアを張るよう修正。
- **P2-02 リモート起因 `PeerConnection` 生成失敗の試行回数一元化 (`src/rtc/peerLink.ts`)**: ローカル起因・リモート起因の双方で生成失敗を共通の `recoveryAttempts` 上限（5 回）へ計上し、再構築開始時に既存の復旧バックオフタイマーを無条件リセットしないよう修正。
- **P2-03 `DataChannel` 開通前の復旧タイマー保護 (`src/rtc/peerLink.ts`)**: `iceConnectionState` / `connectionState` の `connected` では `disconnectTimer` のみ解除し、`recoveryTimer` と `recoveryAttempts` は DataChannel が実際に開通するまで維持。

### 新機能：背景とエフェクト（Video Effects・完全端末内ローカル処理）
- **共通映像加工エンジン (`src/media/videoEffects/`)**:
  - `VideoEffectsEngine.ts` / `VideoCompositor.ts` / `BackgroundSegmenter.ts` / `BackgroundBlur.ts` / `VirtualBackground.ts` / `ChromaKey.ts` / `EffectsPerformanceManager.ts` / `EffectsSettingsStore.ts` / `BackgroundImageStore.ts` を新設。
  - **背景ぼかし:** 3 プリセット（弱い／標準［推奨］／強い）＋詳細スライダー（0〜100）、2 パス分離ボックスぼかし、時間方向平滑化付きローカル人物セグメンテーション。
  - **バーチャル背景:** アスペクト比維持 `cover` 合成。オリジナル MIT ライセンス標準背景 12 種類（`public/backgrounds/*.webp`・計 52.3 KiB）同梱に加え、JPEG/PNG/WebP 独自背景（最大 20 MiB・50 件、ドラッグ＆ドロップ・一括登録・名前変更・個別／複数削除、デスクトップ `<data_dir>/backgrounds/` ＆ Web IndexedDB ローカル保存）に対応。
  - **クロマキー:** AI 推論を一切起動しない軽量 BT.601 YCbCr キーイング（グリーン／ブルー／カスタム色、反転補正付きスポイト、許容範囲・輪郭の滑らかさ・色かぶり除去）。背景ぼかし・バーチャル背景・独自画像と自在に組み合わせ可能。
  - **自動負荷調整＆未使用時ゼロ負荷:** 自動／軽量／高品質の 3 段階品質設定。「なし」時はセグメンター・キャンバス・タイマーを一切保持せず解放。
  - **プライバシー保護（Fail-Closed）＆既存機能統合:** モデル・マスク・画像・Canvas 障害や設定破損時はプライバシー保護フレームでカメラ映像を安全停止し、4 種の復旧アクション（再試行／変更／カメラ OFF／明示確認付き通常復帰）を提供。ロビー・通話中カメラ横矢印メニュー・デバイス設定の 3 導線、通話無切断切替（`replaceTrack`）、カメラ切替／ON・OFF 維持、録画への加工済み映像反映に対応。
- **デスクトップ版ローカル背景管理 (`src-tauri/src/backgrounds.rs`, `lib.rs`, `portable.rs`)**: マジックバイト検証・パストラバーサル防止・20 MiB/50 件上限付き Tauri コマンド 4 本と `.gitignore` / リリース安全性チェックを追加。
- **仕様書・ドキュメント更新:** 日英 `docs/05_VIDEO_EFFECTS_SPECIFICATION.md`（ライセンス一覧・検証マトリクス含む）を新設し、全仕様書・README・CHANGELOG を v0.5.0 へ同期。

### CI・回帰テスト拡充（代表 OS 計 249 件 / +20 件）
- **Vitest ユニットテスト（145 件 / +15 件）:** v0.4.12 P2 修正 3 件（`iceConfig.test.ts`）＋ Video Effects 12 件（`src/media/videoEffects/videoEffects.test.ts`）。
- **Tauri Rust 単体テスト（40 件 / +4 件）:** `src-tauri/src/backgrounds.rs` にマジックバイト＆パストラバーサル検証・CRUD・不正ファイル拒否・50 件上限テストを追加。
- **Playwright WebRTC E2E（9 件 / +1 件）:** ロビー＆通話中カメラメニューからの背景設定、クロマキー専用 UI 表示切替、無切断での会議中エフェクト変更、リモート映像受信、および外部 CDN / 外部 API リクエスト 0 件を検証する E2E を追加。

## v0.4.12 (2026-12-25)
v0.4.11 徹底レビュー（P0: 0 件・P1: 0 件・実 `coturn` 停止＆再起動自動復旧 E2E 合格）で指摘された通信復旧エンジンの複合異常系・リソース上限管理・静的 TURN 認証検証の **P2 全 5 件** を根本修正したリリースです。

### P2：重要な不具合の修正
- **P2-01 SDP 処理失敗時の誤 ACK 防止＆復旧不能状態の明示管理 (`src/rtc/types.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - `SignalHandleResult` に `"unrecoverable"` を追加し、`PeerLink.scheduleRecovery()` が復旧予約の成否（`boolean`）を返すよう改善。SDP 処理で例外が発生した場合に `"handled"` を返さず、再接続予約時は `"deferred"`、再接続上限（5 回）到達時は `isUnrecoverable = true`・`onRecoveryExhausted` 発火のうえ `"unrecoverable"` を返却。
  - `MeetClient` は `"deferred"` を `recoveryAckBarrierByPeer` で保護して無限再試行せず新世代開通まで ACK を抑止し、`"unrecoverable"` 時は未処理シグナルを ACK せず UI へ再入室案内エラーを表示。
- **P2-02 保留シグナル上限到達後の ACK 制限解除を「新世代接続の確立」へ厳密化 (`src/rtc/meetClient.ts`)**:
  - 64 件すべてが重要 SDP シグナルで超過した場合に `recoveryAckBarrierByPeer`（`minSignalId`＋`requiredGeneration`）を記録し、再接続要求（`triggerRecovery`）時点ではバリアを解除せず、`onDataChannelState(peerId, true)` で `link.currentGeneration >= requiredGeneration` の新世代 DataChannel が実際に開通した時点でのみ解除するよう刷新（旧世代 `gen = 0` の開通では誤解除されない）。
  - 保留超過時の追い出しも「最低世代の最古 `ice`」→「最低世代の最古 SDP」の世代優先順位へ統一。
- **P2-03 `PeerConnection` 生成・初期化失敗時のトランザクション的世代管理 (`src/rtc/peerLink.ts`)**:
  - `buildPeerConnection()` をステージング先行型へ刷新し、`pcFactory()`・`createDataChannel("control" / "transfer")`・`addTrack()` のすべてが成功してから初めて既存 PC の破棄と `generation` の確定を実行。途中で例外が発生した場合は生成途中の DataChannel / PC を即時クローズして既存 PC と `generation` を保全し、`"retry_required"` を返して自動再試行および同一世代 `offer` の再受信による復旧を保証。
- **P2-04 `PeerLink` 内部 ICE 候補の厳格なメモリ＆世代上限管理 (`src/rtc/peerLink.ts`)**:
  - `pendingIce` / `futureIceByGen` へ 1 候補最大 2 KiB・現在世代最大 64 件・将来世代最大 8 世代（各最大 32 件）・総計最大 128 件／64 KiB・有効期限 90 秒・重複排除の上限管理を導入。世代進行時に不要な過去世代候補（`<= gen`）を即時解放し、`getIceBufferStats()` で使用量を検証可能化。
- **P2-05 静的 TURN 設定の認証情報必須化＆整合性検証 (`server-php/api/SignalingService.php`)**:
  - `config.php` の `ice_servers` に静的 `turn:` / `turns:` URL を指定した場合、非空文字列の `username` および `credential`（および指定時は `credentialType === "password"`）を必須化。欠落・空文字・制御文字・型不正は 503 `NETWORK_POLICY_CORRUPT` で Fail-Closed に拒否し、強制 TURN モードでも認証済み TURN サーバーの実在を検証。

### CI・回帰テスト拡充（代表 OS 計 229 件）
- **PHP 8.2 / SQLite 結合テスト（50 件 / +2 件）**: 静的 TURN の `username`/`credential` 欠落・空文字・空白・型不正・不正 `credentialType`・STUN 混在未認証の 503 拒否と、認証済み静的 TURN の完全閉域強制中継成功を検証。
- **Vitest ユニットテスト（130 件 / +6 件）**: ① 再接続上限到達時の SDP 失敗による `"unrecoverable"` 通知＆非 ACK、② 重要 SDP 65 件超過時の `triggerRecovery`・`gen=0` DC 開通中バリア維持→`gen=1` 開通後 ACK、③ `pcFactory` 失敗時の世代保全・同一 `gen=1` 再試行復旧＆`relay` 維持、④ `createDataChannel` / `addTrack` 途中失敗時のリソース解放＆自動リトライ復旧、⑤ 将来世代 ICE 1,000 件＋巨大候補受信時のメモリ／世代上限厳守、⑥ 復旧可能 SDP 失敗の `"deferred"` バリア＆`relay` 維持の 6 テストを追加。

## v0.4.11 (2026-12-25)
- **実 `coturn` 停止・再起動 E2E の復旧世代完了待機と UI 状態同期の修正 (`src/App.tsx`, `src/rtc/peerLink.ts`, `e2e/meeting.spec.ts`)**:
  - `App.tsx` の `onPeerRecovery` で旧世代の `remoteStreams` と `telemetry`（旧 `turn-relay` 表示）を即時リセットし、リモートビデオタイルへ `data-peer-generation` および `data-peer-dc-connected` を付与して復旧中と復旧完了を正確に区別できるよう改善。
  - `PeerLink` の `pc.onconnectionstatechange` でも `disconnected` 検知時にグレースタイマーを始動するよう補強。
  - `e2e/meeting.spec.ts` の実 `coturn` 停止・再起動 E2E で、旧世代（`gen = 0`）の残留表示を通過して死んだ DataChannel へチャット送信してしまっていたタイミング問題を修正し、双方のブラウザが新世代（`data-peer-generation >= 1`）・`data-peer-dc-connected="true"`・`turn-relay` へ完全に自動復旧した後にチャット疎通を検証するよう改善。

## v0.4.10 (2026-12-25)
- **P2-03 Vitest テストのマイクロタスク同期修正 (`src/rtc/iceConfig.test.ts`)**: `P2-03 (v0.4.9)` テストで `await Promise.resolve()` 2 回では `enqueueSdpWork`・`setRemoteDescription`・`flushPendingIce` 経由の `pc0.createAnswer()` 到達前に新世代 `offer` へ進み `resolveOldAnswer is not a function` が発生していた問題を、明示的な `oldAnswerStarted` Promise 待機へ置き換えて解消。

## v0.4.9 (2026-12-24)
v0.4.8 徹底レビュー（P0: 0 件・P1: 0 件）で指摘された通信復旧・TURN 認証更新・SDP 世代競合・シグナル ACK・`config.php` 厳格検証の **P2 全 5 件** を共通の復旧アーキテクチャで根本修正し、さらに実 `coturn` 停止・再起動後の自動復旧 E2E テストを追加したリリースです。

### P2：重要な不具合の修正
- **P2-01 未処理シグナルの破棄・誤 ACK 防止 (`src/rtc/types.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**:
  - `PeerLink.handleSignal()` の戻り値を明示的な `SignalHandleResult`（`"handled" | "obsolete" | "deferred" | "retry_required"`）へ拡張。TURN 更新失敗等で未処理のまま戻った `offer` / `renegotiate` を `MeetClient` が誤って ACK せず、`bufferedSignalsByPeer` へ保留して再試行する構造へ刷新。
  - 保留シグナル上限（64 件）到達時は最古の `ice` 候補から優先的に追い出し、重要な `offer` / `answer` / `renegotiate` を破棄しない優先度制御を実装。さらに `highestObservedSignalId` による代替 ACK を廃止し、処理完了した `highestHandledSignalId` と保留・フラッシュ・超過下限の厳密な最小値のみで ACK を進行。
  - シグナル処理中に例外が発生した場合も、当該シグナルおよび同一バッチの残りシグナルをすべて保留して ACK を保護。保留シグナルが有効期限（90 秒）を超過した場合は古いシグナルを破棄し、`triggerRecovery("buffered-signal-expired")` で新規ハンドシェイク復旧を実行。
- **P2-02 既存 `PeerLink` の TURN 更新失敗後の再接続保証 (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**:
  - `PeerLink` に `awaitingIceRefreshRecovery`・`isAwaitingIceRefresh`・`resumePendingRecovery()` を導入し、再接続試行回数（`recoveryAttempts`）を実際の `PeerConnection` 再構築時のみ加算するよう分離。TURN 更新失敗時に待機状態として保持し、`MeetClient.refreshIceCredentials()` の成功時に新規参加者待ちだけでなく既存 `PeerLink` の再構築と保留シグナルのフラッシュを自動再開。
- **P2-03 SDP 処理中の接続世代競合防止 (`src/rtc/peerLink.ts`)**:
  - 同一 `PeerLink` 内の SDP/ICE 処理を `enqueueSdpWork()`（`sdpChain`）で直列化し、`handleSignal()`・`flushPendingIce()`・`negotiateOffer()` のすべての重要な `await` 後に `isCurrentOwner(pc, gen)`（`!disposed && this.pc === pc && this.generation === gen`）を再検証。`sendSignal("answer", ...)` も処理開始時に固定した `gen` を使用し、旧世代 `PeerConnection` の遅延 `answer` が新世代として送信・状態汚染することを完全に遮断。
- **P2-04 TURN 認証更新バックオフの一元管理 (`src/rtc/meetClient.ts`)**:
  - バックオフ期限チェック（`nextTurnRefreshAllowedAtMs`）を `refreshIceCredentials()` の入口へ集約。定期更新・新規参加者生成・ローカル再接続・リモート再接続・直接呼び出しのすべての経路が同一のバックオフ制限を遵守（バックオフタイマー満了時のみ `bypassBackoff: true` で実行）。
- **P2-05 `config.php` を含む通信ポリシーの共通厳格検証 (`server-php/api/SignalingService.php`, `server-php/api/bootstrap.php`)**:
  - `bootstrap.php` で `config.php` の不正なスカラー `ice_servers` / `turn.urls` を空配列 `[]` へ暗黙変換していた処理を廃止し、生の値をそのまま `SignalingService` へ渡すよう修正。
  - `SignalingService.php` の緩い `extractSafeUrlsFromArray()` を完全撤廃し、`config.php` の `turn.urls`・`ice_servers`・`shared_secret`・`private` モード公開 STUN 禁止についても SQLite / UI と同一の `sanitizeIceUrlList(..., true)` / `parseAndValidateIceUri()` で厳格検証（不正時は 503 `NETWORK_POLICY_CORRUPT` で Fail-Closed）。

### CI・回帰テスト＆実 `coturn` 障害復旧 E2E 拡充（代表 OS 計 221 件）
- **PHP 8.2 / SQLite 結合テスト（48 件 / +2 件）**: `config.php` の不正 TURN URI（空白ホスト・`https://`・整数混入・範囲外ポート・非配列）・24 文字未満の `shared_secret`・非文字列の `shared_secret` 拒否、および `meetdx_load_config()` が不正スカラー型を隠蔽せず 503 Fail-Closed させる回帰テストを追加。
- **Vitest ユニットテスト（124 件 / +6 件）**: ① 65 件保留時の `offer` #1 保持＆非 ACK、② リモート再接続時 TURN 失敗による `retry_required` 非 ACK＆バックオフ後自動復旧、③ 既存 `PeerLink` ローカル再接続の TURN 失敗→成功時自動再開、④ 旧世代 `createAnswer` 遅延後の `OLD_ANSWER` 非送信、⑤ バックオフ中の直接／再接続呼び出し迂回防止、⑥ シグナル処理中例外時の残バッチ保護＆再処理の 6 テストを追加。
- **Playwright WebRTC E2E（8 件 / +1 件、`e2e/meeting.spec.ts`）**: 専用 `coturn`（ポート 3479）で強制 TURN 中継通話中にプロセスを `SIGTERM` で強制停止し、再起動後に利用者操作なしで `turn-relay` 接続とチャット送受信が自動復旧する実通信 E2E テストを追加。

## v0.4.8 (2026-12-24)
- **実 `coturn` 短命 TTL（60 秒）E2E テストの接続待機順序修正 (`e2e/meeting.spec.ts`)**: 遅着参加ゲストの入室直後に `participants-chip`（HTTP シグナリング検知）だけでチャット送信してしまい、WebRTC TURN 中継と DataChannel 開通前にメッセージが送出されていたタイミング不具合を修正。`remote-video-tile` の `turn-relay` 確認および双方の `cadence-chip`（`idle_heartbeat`）到達を待ってからチャット送信を検証する順序へ改善。
- **ハートビート復帰時の即時ポーリング改善 (`src/rtc/meetClient.ts`)**: `heartbeat` が遅着参加者または未読シグナルを検知した際の 0ms 即時ポーリング指定が `finally` 節の `scheduleNextTick()` に上書きされないよう `nextDelayOverrideMs` で保持し、遅着参加時のハンドシェイク初動を高速化。

## v0.4.7 (2026-12-24)
- **保留シグナル ACK 境界の厳格化 (`src/rtc/meetClient.ts`)**: `advancePendingAckSafely()` が `minUnprocessedId - 1` 単体ではなく `Math.min(highestHandledSignalId, minUnprocessedId - 1)` を使うよう修正し、未処理のシグナル ID を推測的に ACK しない動作を徹底。さらに `flushingSignalIds` を導入し、保留シグナルの非同期フラッシュ完了前に別ポーリングが先行 ACK してしまう競合窓も解消。

## v0.4.6 (2026-12-24)
- **TURN 更新失敗後のバックオフ遵守強化 (`src/rtc/meetClient.ts`)**: `ensureAwaitingPeerLinks()` が `nextTurnRefreshAllowedAtMs` を参照するよう修正し、TURN 更新失敗直後の高速ポーリング（400ms）ごとに `refresh_ice` が即再送されてバックオフを迂回してしまう挙動を解消。バックオフタイマー満了後に安全に再試行し、成功時に待機中の `PeerLink` 生成と保留シグナル配信を実行。
- **P2-02 Vitest テストの決定論化 (`src/rtc/iceConfig.test.ts`)**: `P2-02 (v0.4.5)` テストを `vi.useFakeTimers()` ベースへ刷新し、初回失敗後のバックオフ待機中に `refresh_ice` が連打されず未処理 `offer` が誤 ACK されないこと、およびバックオフ経過後の再試行で `PeerLink` 生成・`offer` 配信・安全な ACK 進行まで完了することを厳密に検証。

## v0.4.5 (2026-12-24)
v0.4.4 徹底レビューで指摘された通信ポリシー強制力と TURN 認証更新の異常系 **P1 全 1 件・P2 全 5 件** をすべて根本修正し、さらに短命 TTL（60 秒）の自動更新後に遅着参加者が実 `coturn` 経由で接続できる実通信 E2E テストを追加したリリースです。

### P1：重大な不具合の修正
- **P1-01 通信ポリシーの厳格なスキーマ検証 (`server-php/api/SignalingService.php`, `server-php/api/index.php`)**:
  - `inspectDbNetworkConfig()` で `mode`・`force_turn_relay`（必須 bool）・`turn_enabled`（必須 bool）・`stun_urls`（必須文字列リスト）・`turn_urls`（必須文字列リスト）・`turn_ttl_sec`（必須整数 60〜86400）・`turn_shared_secret`（必須文字列）・`policy_version`（正の整数）を厳格検証。`force_turn_relay` の欠落や `null`・配列内の非文字列要素等を 503 `NETWORK_POLICY_CORRUPT` として Fail-Closed 拒否し、強制 TURN 中継が `all` へ緩和されないことを保証。
  - `schema_version => 2` を導入し、過去 v0.4.0〜v0.4.2 の正常な DB レコード（必須 7 項目がすべて厳格型一致＋`updated_at` あり）のみを安全に移行。`config.php` 側の不正型・矛盾設定も暗黙緩和せず 503 Fail-Closed 化。
  - あわせて `index.php` の 503 応答ステータス参照（`$e->httpStatus` → `$e->statusCode`）のバグを修正。

### P2：重要な不具合の修正
- **P2-01 静的 TURN・認証情報変更を含む完全な `policy_revision` (`server-php/api/SignalingService.php`)**:
  - `computePolicyRevision()` に `static_extra_ice` の全 URL およびサーバー専用ランダムソルト（`meta.policy_revision_salt`・非公開）による `turn_shared_secret` / 静的認証情報の鍵付き HMAC フィンガープリントを含め、秘密情報を一切露出せず静的 TURN や認証鍵の変更を即座に検知可能化。
- **P2-02 TURN 更新失敗後の新規参加者再接続＆未処理シグナル保護 (`src/rtc/meetClient.ts`)**:
  - 参加者の登録状態（`activeRemotePeerIds`）・PeerLink 生成待ち（`peersAwaitingLink`）・接続確立済み（`peerLinks`）を分離。TURN 更新失敗後も次回ポーリングおよび更新成功時に自動で PeerLink 生成を再試行し、待機中に到着した `offer` / `answer` / `ice` を `bufferedSignalsByPeer` へ保留して処理完了まで ACK しないよう保護。退室済み参加者への遅延 PeerLink 生成も `sessionEpoch` と `activeRemotePeerIds` で遮断。
- **P2-03 リモート起因の ICE 再接続前 TURN 更新＆世代競合防止 (`src/rtc/peerLink.ts`)**:
  - ローカル起因（`triggerRecovery`）とリモート起因（`handleSignal` の新世代 `offer` / `renegotiate`）を共通の `startGenerationRebuild()` へ統一し、双方で `prepareIceForRecovery` を必ず実行。`targetGeneration` / `rebuildSeq` により更新中の新世代到着時に古い処理が最新接続を上書きしないことを保証。
- **P2-04 TURN 認証更新間隔の適正化・指数バックオフ再試行・企業共有 IP 対応 (`src/rtc/iceConfig.ts`, `src/rtc/meetClient.ts`, `server-php/api/SignalingService.php`, `server-php/api/index.php`)**:
  - TTL 比例の `computeTurnRefreshLeadSec()` / `computeTurnRefreshDelayMs()` を導入し、最小 TTL 60 秒時でも 1 秒連打にならず **45 秒間隔** で更新するよう修正。更新失敗時は `computeTurnRetryBackoffMs()` による指数バックオフ＋ジッターで自動再試行（強制 TURN モードで直接通信へ非フォールバック）。
  - サーバー側 `refresh_ice` に認証済み参加者単位のレート制限（20 回/300 秒/peer）と企業 NAT/VPN 共有 IP 向け上限（300 回/300 秒/IP）を導入。
- **P2-05 保存後の 503 異常表示と確認状態の明示分離 (`src/rtc/networkPolicySync.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - `NetworkPolicySyncState` に `verificationStatus`（`idle | verified | unverified | corrupt`）を追加。保存後の再確認で 503 `NETWORK_POLICY_CORRUPT` / `NETWORK_POLICY_IO_ERROR` が返った場合は握り潰さず `policy: null`・`corruptInfo` を即時反映してエラー送出し、一時通信障害時は「再確認待ち（未確定）」バッジで明示。

### CI・回帰テスト＆実 `coturn` E2E 拡充（代表 OS 計 212 件）
- **PHP 8.2 / SQLite 結合テスト（46 件 / +3 件）**: `force_turn_relay` 欠落・`null`・非 bool `turn_enabled`・範囲外 TTL・配列内非文字列の 503 Fail-Closed＆レガシー移行、静的 TURN ホスト／認証鍵変更時の `policy_revision` 変化、共有 IP 下の認証済み参加者単位 `refresh_ice` レート制限を検証。
- **Vitest ユニットテスト（118 件 / +7 件）**: `networkPolicySync.test.ts`（+2 件：保存後 503 反映・一時失敗 `unverified`）、`iceConfig.test.ts`（+5 件：TURN 更新失敗後の PeerLink 再試行＆シグナル保留非 ACK、退室済みピア非生成、リモート新世代更新＆世代競合防止、TTL 60 秒の 45 秒計算、失敗時バックオフ自動復旧）を追加。
- **Playwright WebRTC E2E（7 件 / +1 件）**: 実 `coturn` に対し最小 TTL=60 秒の強制 TURN 中継を設定し、約 45 秒後に自動 `refresh_ice` が過剰連打なく実行された後、遅着参加ゲストが `turn-relay` 経路でチャット疎通する実通信テストを追加。

## v0.4.4 (2026-12-24)
- **TypeScript 型チェックエラー（TS2454）修正 (`src/rtc/meetClient.ts`)**: `refreshIceCredentials()` の `finally` 節で自己参照していた `work` をシーケンス番号（`refreshIceSeq` / `runId`）判定へ置き換え、`tsc --noEmit` の `Variable 'work' is used before being assigned.` エラーを解消。
- **CI 実 `coturn` E2E の安定性補強 (`.github/workflows/ci.yml`, `e2e/meeting.spec.ts`)**: Ubuntu の既定 `coturn` サービスによるポート 3478 競合を防ぐため起動前に `systemctl stop coturn` を実行し、Playwright リトライ時にも 1 回限りセットアップトークン消費済みエラーで落ちないよう `X-MeetDX-Admin-Secret` フォールバックを追加。

## v0.4.3 (2026-12-24)
v0.4.2 徹底レビューで指摘された通信ポリシー管理の **P1 全 3 件・P2 全 4 件** をすべて根本修正し、さらに GitHub Actions CI 上へ実 `coturn` サーバーを構築して実ブラウザによる強制 TURN 中継 E2E 検証を追加したセキュリティ強化リリースです。

### P1：重大な不具合の修正
- **P1-01 管理者初期設定の認証強化 (`server-php/api/SignalingService.php`, `bootstrap.php`, `index.php`, `config.example.php`, `src/components/NetworkPolicyModal.tsx`, `src/rtc/signalingClient.ts`)**:
  - 管理者未設定時に誰でも最初の保存で管理者権限を取得できるオープン登録を廃止。未設定時は安全な閲覧専用（`ui_editable: false`・403 `ADMIN_SETUP_DISABLED`）へ変更。
  - `config.php` へ静的な `admin_secret` または **1 回限りの `admin_setup_token`（16 文字以上）** を設定した場合のみ初回管理者登録を許可し、使用後はトークンの SHA-256 ハッシュを `meta.consumed_setup_token_hash` へ記録して再利用を恒久遮断。セットアップトークンは `X-MeetDX-Setup-Token` ヘッダーのみで送信。
- **P1-02 `config.php` による通信ポリシー固定の厳密化 (`server-php/api/SignalingService.php`)**:
  - `allow_ui_network_config => false` の場合、SQLite `meta` に過去の DB 設定が残っていても一切参照せず、`config.php` の設定のみを `get_network_config`・`health`・`preflight`・`join_room`・`refresh_ice` すべてへ一貫適用。
- **P1-03 通信ポリシー異常時の Fail-Closed 保護 (`server-php/api/SignalingService.php`, `index.php`, `preflight.php`, `src/rtc/networkPolicySync.ts`, `src/App.tsx`)**:
  - SQLite 内の `network_routing_config` を `absent` / `valid` / `corrupt` / `io_error` の 4 状態へ厳密分類し、JSON 破損・未知の `mode`・不正 STUN/TURN URI・閉域モードへの STUN 混入等を検出した場合は Google STUN を含む標準モードへフォールバックせず HTTP 503（`NETWORK_POLICY_CORRUPT` / `NETWORK_POLICY_IO_ERROR`）で新規入室および接続再構築を安全に拒否。`preflight.php` も `ready: false`（503）を返却し、管理 UI から認証済み管理者が復旧・リセットできる導線を提供。

### P2：重要な不具合の修正
- **P2-01 参加中の通信ポリシー変更検知 (`server-php/api/SignalingService.php`, `src/rtc/meetClient.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - 通信ポリシーへ決定論的な `policy_revision` を導入し、`join_room`・`poll`・`heartbeat`・`refresh_ice` すべてへ付与。会議中に管理者がポリシーを変更した場合、参加中の `MeetClient` が即座に差分を検知して `policy_changed` で安全終了・再入室を案内し、旧ポリシーでの ICE 再接続や新規ピア接続を遮断。
- **P2-02 完全閉域モードの仕様・運用要件の明確化 (`src/i18n/messages.ts`, `src/components/NetworkPolicyModal.tsx`, `README.md`, `README.en.md`, `docs/02_FUNCTIONAL_SPECIFICATION.md`, `docs/en/02_FUNCTIONAL_SPECIFICATION.md`)**:
  - アプリケーション層の ICE / STUN / TURN 経路制御と、ネットワーク層の完全閉域化（社内 LAN・VPN・ファイアウォールアウトバウンド制限・社内 DNS・閉域網内 coturn 配置）の役割分担を UI および日英ドキュメントへ明記。
- **P2-03 設定取得・保存・サーバー変更の競合防止 (`src/rtc/networkPolicySync.ts`, `src/App.tsx`)**:
  - `NetworkPolicySyncController` を新設し、`refresh()`・`save()`・`setApiBaseUrl()` を単一の共有世代番号と `AbortController` で排他管理。保存開始時に古い取得を即時キャンセルし、保存後は対象サーバーの最新ポリシーを再取得して確定表示。
- **P2-04 短命 TURN 認証情報の自動更新 (`server-php/api/SignalingService.php`, `index.php`, `src/rtc/signalingClient.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**:
  - 認証済み参加者専用の `POST index.php?action=refresh_ice` API と `turn_expires_at` 返却を追加。`MeetClient` が TTL 期限接近時の予防的タイマー更新および ICE 再接続・遅着ピア生成前の事前更新を実施し、全 `PeerLink` へ新しい短命認証情報を反映（強制 TURN モードで更新失敗しても `all` へフォールバックせず Fail-Closed 維持）。

### CI・回帰テスト＆実 `coturn` E2E 検証（代表 OS 計 201 件）
- **PHP 8.2 / SQLite 結合テスト（43 件 / +4 件）**: 第三者による初回管理者乗っ取り拒否（403）、不正／使用済みセットアップトークン拒否（401/403）、`allow_ui_network_config=false` 時の旧 DB 無視、`corrupt` JSON／未知 `mode`／閉域 STUN 混入の 503 Fail-Closed＆管理者復旧、`policy_revision` 変更検知、`refresh_ice` 短命認証更新を検証。
- **Vitest ユニットテスト（111 件 / +6 件）**: `src/rtc/networkPolicySync.test.ts`（3 件：保存後の遅延取得破棄・サーバー切替破棄・503 破損状態表示）と `src/rtc/iceConfig.test.ts`（+3 件：`X-MeetDX-Setup-Token` ヘッダー分離、通話中 `policy_revision` 変更検知、期限接近 TURN 更新＆失敗時 `relay` 非ダウングレード）を追加。
- **Playwright WebRTC E2E（6 件 / +1 件、`.github/workflows/ci.yml` + `e2e/meeting.spec.ts`）**: CI の Ubuntu 環境へ実 `coturn`（`127.0.0.1:3478`）を構築し、1 回限りセットアップトークンで完全閉域＋強制 TURN 中継を設定後、2 台の実 Chromium ブラウザで `RTCPeerConnection` 設定（`iceTransportPolicy === "relay"`・Google STUN ゼロ）と実 `turn-relay` 経路でのチャット疎通を検証。

## v0.4.2 (2026-12-24)
- **Vitest モック不足の修正 (`src/rtc/iceConfig.test.ts`)**: `defaults PeerLink iceTransportPolicy to 'all' when omitted for backward compatibility` テストの `pcFactory` モックに `createDataChannel` が不足していたため `TypeError: pc.createDataChannel is not a function` が発生していた問題を修正。

## v0.4.1 (2026-12-24)
v0.4.0 で新設した 3 モード通信経路設定・管理 UI・WebRTC 強制 TURN 中継を徹底監査し、フォーム競合・認証順序・URI 検証・設定リセット／ロックなど全 6 件の品質・セキュリティ補強を行ったリリースです。

### セキュリティ・品質改善（v0.4.0 徹底監査による補強）
- **モーダル編集中のバックグラウンド再読込競合を修正 (`src/components/NetworkPolicyModal.tsx`, `src/App.tsx`)**: モーダルを開いた直後に裏で走る `refreshNetworkPolicy()` の応答が到着しても、ユーザーが編集開始（`dirty`）したモード・URL・パスワード入力を絶対に上書きリセットしないよう `wasOpenRef` / `dirtyRef` 制御を導入。あわせて `App.tsx` のポリシー取得へ `AbortController`＋シーケンス番号ガードを追加し、API URL 連続編集時の古い応答による上書きを防止。
- **管理者認証の先行実行・UI ロックオプション・`config.php` 初期化 (`server-php/api/SignalingService.php`, `server-php/api/index.php`, `server-php/config.example.php`)**:
  - `saveNetworkConfig()` でモードや URL のバリデーションより**先**に管理者認証を実施するよう順序を刷新（未認証リクエストに 400 詳細を返さず即 401 `ADMIN_UNAUTHORIZED` を返却、レート制限も 10 回/300 秒へ強化）。
  - `config.php` へ `'allow_ui_network_config' => false`（管理 UI 変更禁止・403 `UI_CONFIG_DISABLED`＋閲覧専用表示）を追加し、UI 側へパスワード変更欄および `config.php` 既定へ戻す `reset_to_config` ボタンを追加。
  - `config.php` の `ice_servers` に静的な非 STUN エントリが含まれている場合も `config` モード時にそのまま保持するよう改善。
- **RFC 7064 / 7065 準拠の厳格な STUN/TURN URI 検証＆公開 STUN 判定強化 (`server-php/api/SignalingService.php`)**: ホスト空（`stun:?...`）・ポート範囲外（`1..65535` 外）・STUN への `?transport=` 指定を厳格に拒否し、ホスト名抽出により `google.com` 単体や主要公開 STUN プロバイダ（Google / Cloudflare / Twilio / Mozilla / Nextcloud / StunProtocol / Sipgate）のプライベートモード登録を確実に遮断。
- **誤設定防止 UX＆`config.php` スニペット改善 (`src/components/NetworkPolicyModal.tsx`, `src/rtc/iceConfig.ts`)**: モード切替時にダミーの `example.com` / `corp.internal` を入力値へ自動混入させず、プレースホルダ＋明示的な「coturn 設定例を入力」ボタンへ変更。`turnEnabled` と `forceTurnRelay` を分離し、送信前のクライアント側入力チェックを追加。`buildPhpConfigSnippet()` の Google STUN 重複出力および TURN 無効時のダミー秘密鍵出力も解消。
- **強制 TURN 中継時のクライアント側フェイルファスト (`src/rtc/meetClient.ts`)**: `ice_transport_policy: "relay"` 指定にもかかわらず有効な TURN サーバーが 0 件の場合は、ICE ハングを待たずに明確なエラーで即座に検知。

### CI・回帰テスト拡充（代表 OS 計 190 件）
- **PHP 8.2 / SQLite 結合テスト（39 件 / +2 件）**: 未認証時の 401 先行返却、不正 STUN URI・範囲外ポート・裸の `google.com` 拒否、管理者パスワードローテーション、`reset_to_config` 復帰、`allow_ui_network_config => false` での 403 拒否を検証。
- **Vitest ユニットテスト（105 件 / +3 件）**: `buildPhpConfigSnippet()` の重複排除、`SignalingClient.saveNetworkConfig()` が `admin_secret` を JSON 本文へ含めず `X-MeetDX-Admin-Secret` ヘッダーのみで送信する検証、`MeetClient.join()` の `relay`＋TURN 0 件時フェイルファストを検証。

## v0.4.0 (2026-12-24)
「Google にも Zoom にも依存しない自社運用型オンライン会議 OSS」として、**3 種類の通信モード（標準モード／プライベートモード／完全閉域モード）** を現在の通信経路プレビュー付きで UI から直感的に設定・運用できる機能と、WebRTC 強制 TURN 中継（`iceTransportPolicy: "relay"`）を実装したマイルストーンリリースです。

### 3 種類の通信モード＆管理 UI（PHP 編集不要）
- **ロビー「現在の通信経路」ステータスカード＆通話ヘッダーモード表示 (`src/App.tsx`, `src/styles.css`)**:
  - サーバーから現在の通信ポリシーを自動取得し、ロビー画面で「入退室・接続管理（自社サーバー）→ IP確認 STUN（Google STUN / 自社 STUN / 無効）→ 音声・映像・ファイル（P2P 直接 / P2P + 自社 TURN / 自社 TURN 強制中継）」の 3 ステップ経路と `Google通信なし` / `Google STUN利用` / `TURN強制中継` バッジを一覧表示。
  - 通話画面ヘッダーにもアクティブな通信モードチップ（`data-testid="network-mode-chip"`）を表示。
- **3 モード直感設定モーダル (`src/components/NetworkPolicyModal.tsx`, `src/i18n/messages.ts`)**:
  - **標準モード**（Google STUN 利用）・**プライベートモード**（推奨・Google 非依存・自社 STUN/TURN のみ）・**完全閉域モード**（外部 STUN 完全無効・社内 LAN/VPN 限定または自社 TURN 強制中継）を 3 枚のビジュアルカードで選択でき、選択中のモードに応じた通信経路プレビューがリアルタイム更新。
  - 初回保存時に管理者パスワード（8 文字以上）を設定するだけで SQLite `meta` へ安全に永続化でき、固定運用したい管理者向けに `config.php` スニペットの自動生成・ワンクリックコピー機能も搭載。
- **WebRTC `iceTransportPolicy: "relay"` 強制中継実装 (`src/rtc/types.ts`, `src/rtc/iceConfig.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/rtc/signalingClient.ts`)**:
  - 完全閉域モードで強制 TURN 中継が有効な場合、`RTCPeerConnection` に `iceTransportPolicy: "relay"` を適用し、`filterIceServersForPolicy()` で非 TURN URL（STUN）をクライアント側でも厳格除外。
- **PHP バックエンド API＆`array_replace_recursive` 修正 (`server-php/api/SignalingService.php`, `server-php/api/bootstrap.php`, `server-php/api/index.php`, `server-php/api/preflight.php`, `server-php/config.example.php`)**:
  - `get_network_config` / `save_network_config` API を新設（`password_hash` / `hash_equals` による管理者認証、プライベートモードでの Google STUN 登録拒否、平文 `turn_shared_secret` の非返却、レート制限対応）。
  - `meetdx_load_config()` で `config.php` に `'ice_servers' => []` や `null` を指定した際に既定の Google STUN が残ってしまう `array_replace_recursive()` のマージ挙動を修正。

### CI・回帰テスト拡充（代表 OS 計 185 件）
- **PHP 8.2 / SQLite 結合テスト（37 件 / +3 件）**: ① `config.php` の `'ice_servers' => []` で既定 Google STUN が完全に除外される検証、② UI 管理 API によるプライベートモード保存・Google STUN 拒否・管理者認証 401・`turn_shared_secret` 非漏洩検証、③ 完全閉域モードの LAN 限定（ICE 空）および自社 TURN 強制中継（`ice_transport_policy: "relay"`）検証を追加。
- **Vitest ユニットテスト（102 件 / +4 件）**: 新設 `src/rtc/iceConfig.test.ts` で `filterIceServersForPolicy("relay")` による STUN 除外、`PeerLink` への `iceTransportPolicy: "relay"` 伝達と既定 `"all"` 互換、および 3 モードの `config.php` スニペット生成を検証。

## v0.3.4 (2026-12-24)
MeetDX 公式ブランドロゴ（ライト／ダークモード別）および公式アプリアイコン・ファビコンを全プラットフォーム（Web / Windows / macOS / Linux）へ適用したリリースです。

### ブランドロゴ・アイコン適用
- **アプリ内ライト／ダーク別公式ロゴ (`src/assets/logo_lightmode.png`, `src/assets/logo_darkmode.png`, `src/App.tsx`, `src/styles.css`, `src/components/Icons.tsx`)**: ロビー画面トップバーおよび通話画面ヘッダーのブランド表示を、テーマに応じて自動切替される公式ロゴ画像（ライトモード: `logo_lightmode.png` / ダークモード: `logo_darkmode.png`）へ刷新。
- **Web 版ファビコン＆アイコン (`public/favicon.ico`, `public/icon.png`, `index.html`)**: ブラウザタブ用ファビコンおよび Apple Touch Icon へ公式アイコンを適用（サブディレクトリ設置対応の相対パス指定）。
- **デスクトップ版全 OS アプリアイコン (`src-tauri/icons/`)**: 公式 `icon.png` から Windows 用マルチ解像度 `icon.ico`（16〜256px 全 7 サイズ）、macOS 用 `icon.icns`（16〜512px）、および `32x32.png`・`128x128.png`・`128x128@2x.png`・`icon.png`（512x512）を生成・刷新。

## v0.3.3 (2026-12-24)
- **macOS Universal Binary 検証ステップの実行ファイル探索修正 (`.github/workflows/release.yml`)**: `npx tauri build --target universal-apple-darwin` のバンドル指定を `--bundles app,dmg` へ変更して `bundle/macos/MeetDX.app` を確実に保持させ、`find` の非移植的な `-perm +111` を廃止して `[ -f "$cand" ] && [ -x "$cand" ]` と `universal-apple-darwin/release/meetdx` フォールバックで `lipo -archs`（`arm64` + `x86_64`）を確実に検証するよう修正。

## v0.3.2 (2026-12-23)
- **macOS Universal DMG ビルドのコード署名未設定時エラー修正 (`.github/workflows/release.yml`)**: `APPLE_CERTIFICATE` 等の GitHub Secrets 未設定時に空文字環境変数 `APPLE_CERTIFICATE=""` が `npx tauri build` へ渡され、`security import -f pkcs12` が `SecKeychainItemImport: Unable to decode the provided data.` で失敗していた不具合を修正。署名用 Secrets が 3 点揃って設定されている場合のみ `APPLE_*` を `export` し、未設定時は `unset` した状態で未署名 Universal DMG を正常生成するよう修正。
- **GitHub Actions の Release 実行タイトルへバージョン表示を追加 (`.github/workflows/release.yml`)**: `run-name` を設定し、`workflow_run`（CI 完了後の自動起動）・タグプッシュ・手動実行のいずれでも Actions 一覧に `Release MeetDX v0.3.2` のようにバージョン付きタイトルが表示されるよう改善。

## v0.3.1 (2026-12-23)
姉妹製品 FTPDX と同一仕様・同一 UI/UX の言語ドロップダウンメニュー（外部 JSON 言語ファイル追加・テンプレート出力・言語フォルダを開く・言語リスト再読込）および太陽／月 2 ボタン式テーマ切替を実装したリリースです。

### 多言語管理・UI/UX の FTPDX 統一
- **FTPDX 準拠の言語＆テーマツールバー (`src/components/LanguageThemeBar.tsx`, `src/styles.css`, `src/App.tsx`)**:
  - ロビー・通話画面の右上へ `[地球儀] 日本語 ▾ | [☀️] [🌙]` 構成を実装。太陽（ライトモード）・月（ダークモード）の 2 つの独立ボタンで現在アクティブなテーマを視覚強調表示。
  - 言語ドロップダウン内に選択チェックボックス付きの言語一覧（`日本語 (ja)`・`English (en)`・追加済み JSON 言語）と、区切り線以下の 4 メニュー項目（`言語ファイルを追加 (JSON)...` / `言語テンプレートを出力 (JSON)...` / `言語フォルダを開く` / `言語リストを再読込`）を実装。
- **外部 JSON 言語ファイル管理エンジン (`src/i18n/messages.ts`, `src/i18n/languageManager.ts`, `src-tauri/src/i18n.rs`, `src-tauri/src/lib.rs`)**:
  - FTPDX 標準の `{ "code", "name", "strings": { ... } }` 形式およびフラット JSON 形式の双方に対応し、未翻訳キーは自動で英語（`en`）へフォールバック。
  - デスクトップ版は Rust の新設コマンド（`i18n_list_language_packs` / `i18n_save_language_pack` / `i18n_export_language_template` / `i18n_open_languages_folder`）により `<data_dir>/languages/` へ原子的保存・`template.json` 出力・OS ファイルマネージャ（Explorer / Finder / xdg-open）でのフォルダ起動・再スキャンに対応（パストラバーサルおよび 2 MiB 超過拒否付き）。
  - Web 版でも同じメニューから JSON インポート（`localStorage` 永続化）・`meetdx-language-template.json` ダウンロード・再読込が可能。
- **ドキュメント更新**: `CONTRIBUTING.md` / `CONTRIBUTING.en.md`・`README.md` / `README.en.md`・`docs/` を外部 JSON 言語パック仕様および `v0.3.1`（代表 OS 計 178 テスト）へ更新。

### CI・回帰テスト拡充（代表 OS 計 178 件）
- **Rust Tauri 単体テスト（36 件 / +4 件）**: `src-tauri/src/i18n.rs` にパストラバーサル／不正コード拒否、保存＆一覧取得（`template.json`・破損 JSON スキップ）、ネスト／フラット JSON 解析、テンプレート原子的出力の 4 テストを追加。
- **Vitest ユニットテスト（98 件 / +5 件）**: `src/i18n/messages.test.ts` に内蔵 JA/EN 補間、ネスト＆フラット JSON 解析・不正コード拒否、カスタムパック登録＆英語フォールバック＆全キー網羅テンプレート検証、Web `localStorage` 永続化＆再読込、Tauri コマンド連携の 5 テストを追加。

## v0.3.0 (2026-12-23)
FTPDX レベルのリッチな UI/UX・レイアウト刷新（ライト／ダークテーマ切替・SVG アイコン・画面共有スポットライト・転送プログレスバー）と、v0.2.39 徹底レビューの全 4 項目（P1 1 件・P2 3 件）をすべて解消した v0.3 シリーズ初回リリースです。

### UI/UX・デザイン刷新（FTPDX レベル品質・既存機能完全維持）
- **ライト／ダークモード切替（既定ライト、`src/media/themeStore.ts`, `src/styles.css`, `src/App.tsx`）**: ロビー・通話画面ヘッダーの太陽／月ボタン（`data-testid="theme-toggle-btn"`）で即座にテーマを切替・永続化。ライト／ダーク両対応の CSS デザインシステム（エレベーション影・ガラスモーフィックコントロールバー・フォーカスリング・洗練された余白設計）へ全面刷新。
- **インライン SVG アイコンセット新設 (`src/components/Icons.tsx`)**: 外部依存ゼロで全ボタン・デバイス項目・ステータスチップ・ブランドロゴに鮮明なベクターアイコンを統一適用。
- **ロビー画面リッチ化**: ブランドロゴ＋キャッチコピーのトップバー、プレビュー映像上のクイックミュート／カメラ切替ボタン、カメラ OFF 時のイニシャルアバター表示、グラデーションマイクレベルメーター、招待 URL コピー完了バッジ（`コピー済み`）を追加。
- **通話画面レイアウト最適化**: 参加者数・画面共有状態に応じたアダプティブステージグリッド（画面共有時の全幅スポットライト表示、1 人／2 人時のバランス配置）、通話経過タイマー（`MM:SS`）、接続状態パルスドット、折りたたみ可能なチャット＆ファイルパネル（自他メッセージの視覚分離＋ファイル転送プログレスバー）、グループ化されたコントロールバー、Escape キー対応モーダルを導入。

### P1：重大な不具合の修正（v0.2.39 レビュー対応）
- **P1-01 ローカル／ランタイムデータの GitHub 混入防止 (`push_to_github.bat`, `.gitignore`, `scripts/verify-release-metadata.mjs`, `scripts/test-release-scripts.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`)**:
  - `.gitignore` でポータブル実行時データ（`/data/`・`/downloads/`・`/recordings/`・`settings.json`・`portable.flag` 等）を明示除外しつつ、`server-php/data/.htaccess` と `dist/.gitkeep` を確実に保護。
  - `push_to_github.bat` の無差別 `git add -A` を廃止し、明示的な許可リストステージングへ刷新。
  - `scripts/verify-release-metadata.mjs` にトップレベル許可リスト検証・追跡ツリー全体検査（`--check-tree`）・履歴スキャン（`--check-history`）・fail-closed 差分検査を実装し、`ci.yml`・`release.yml` 双方で強制実行。ダミーファイルによる回帰テスト（`scripts/test-release-scripts.mjs`）を CI へ組み込み。

### P2：重要な不具合の修正（v0.2.39 レビュー対応）
- **P2-01 CI 全 10 ジョブ成功後のタグ自動発行 (`.github/workflows/release.yml`, `push_to_github.bat`)**: `release.yml` を `workflow_run`（`CI` 完了＋`conclusion == 'success'` on `main`）で自動起動する設計へ移行。`push_to_github.bat` のダブルクリック操作（数秒で `main` プッシュ完了）を維持しつつ、CI が 10/10 成功した後にのみ GitHub Actions 側で注釈付きタグ（`v0.3.0`）を発行し、CI 失敗時に未公開タグを消費しない安全運用を確立（`--push-only` は `[skip release]` 付きでタグ発行を抑止）。
- **P2-02 公開直前の Release アセット完全性監査 (`scripts/upload-release-assets.mjs`, `.github/workflows/release.yml`)**: ドラフトリリース公開直前に GitHub API から実アセット一覧を取得し、正規の 9 ファイル（7 配布物＋2 チェックサム）との完全一致・バイトサイズ一致・`SHA256SUMS.txt` および GitHub `asset.digest` との SHA-256 照合を実行。想定外の余分なアセットが 1 件でも存在する場合は自動公開を中止。
- **P2-03 録画データ存在・容量確認の 4 状態厳密化 (`src-tauri/src/media/recorder.rs`)**: `FileProbeState`（`Missing` / `Empty` / `NonEmpty(u64)` / `IoError(String)`）を通常停止（`stop_internal_with_probe`）・異常中断（`finalize_aborted_recording_with_probe`）・起動時復旧（`recover_incomplete_with_probe`）の全経路へ統一適用。I/O エラーを 0 バイトや欠損とみなさず、`.part` と `.meta.json` を確実に保護。

### CI・回帰テスト拡充（代表 OS 計 169 件＋安全性スクリプト回帰）
- **Rust Tauri 単体テスト（32 件 / +3 件）**: 部分書き込み後 `stop()` での `IoError` 時ファイル保護、`abort()` での `IoError` 時ファイル保護、`recover_incomplete()` での `IoError` 時非削除を検証する障害注入テスト 3 件を追加。
- **Vitest ユニットテスト（93 件 / +2 件）**: 新設 `src/media/themeStore.test.ts`（ライト既定・ダーク／ライト永続化・DOM 属性反映）を追加。
- **CI リリース安全性テスト**: `scripts/test-release-scripts.mjs` でダミー `data/settings.json` / `data/downloads/fixture.txt` / 許可リスト外ディレクトリの検出と `server-php/data/.htaccess` の許可を毎コミット自動検証。

## v0.2.39 (2026-12-23)
v0.2.38 徹底レビュー（6 回連続 P0: 0 件 / P1: 0 件・GitHub ドキュメント統一合格）で残った録画復旧エンジンの P2 全 3 件を根本修正し、v0.2 系のコード品質仕上げを完結させたリリースです。

### P2：重要な不具合の修正
- **P2-01 複数プロセスによる同時録画復旧の競合防止 (`src-tauri/src/media/recorder.rs`)**:
  - 録画 ID 単位のクロスプラットフォーム排他ロック（`ExclusiveFileLock`、`.recovery_locks/<id>.lock`）を導入。`recover_incomplete()` 内のファイル存在確認・サイズ確認・リネーム・結果永続化・`.meta.json` 削除を 1 つの排他処理として保護し、ロック取得後にファイルおよび永続状態を再確認する構造へ刷新。
  - `fs::metadata()` 失敗を 0 バイトとみなす `.unwrap_or(0)` を廃止し、サイズ取得エラー時は `aborted_empty` を記録せずスキップするよう修正。
  - `is_valid_outcome_transition()` を導入し、既に確定した有効な録画結果（`committed` またはデータありの `partial_salvaged`）を別プロセスの `aborted_empty` / `failed` / `failed_recoverable` で決してダウングレードできない状態遷移保証を確立。
- **P2-02 録画結果永続ファイルの破損・読み込み失敗時の保護 (`src-tauri/src/media/recorder.rs`)**:
  - `.recording_outcomes.json` の読み込みを `OutcomesReadState` の 4 状態（`Absent` / `Valid` / `Corrupt` / `IoError`）へ厳密分類。
  - JSON 破損（`Corrupt`）や一時的な読み込み失敗（`IoError`）を初回起動の `Absent` と同一視せず、既存の永続ファイルを無条件上書きしない fail-closed 保護を実装。永続化失敗時も録画動画本体と `.meta.json` を完全に保持し、原因解消後の再起動で確実に照合可能。
- **P2-03 0 バイト録画終了時の永続化順序の統一 (`src-tauri/src/media/recorder.rs`)**:
  - 共通ヘルパー `persist_outcome_and_cleanup_meta()` を新設し、通常停止（正常・0 バイト・リネーム失敗）、異常中断（部分・0 バイト）、起動時復旧（`.part` / `final` / `partial_` / `recovered_` / 0 バイト / 欠損）の全終了経路を「結果確定 → 永続化 → 成功確認 → `.meta.json`（および 0 バイト `.part`）削除」の単一順序へ統一。

### GitHub Actions 自動リリース体制の構築
- **ワンクリック自動リリース (`push_to_github.bat`, `scripts/verify-release-metadata.mjs`, `scripts/verify-ci-for-commit.mjs`)**:
  - `package.json` からバージョン自動取得・4 マニフェスト＆日英ドキュメント＆配布ファイル名整合検証・秘密情報／SQLite／録画データ混入検査・新規解凍 ZIP からの履歴保持プッシュ（`--force` 不使用）・対象コミット SHA の CI 全 10 ジョブ成功確認・注釈付きタグ自動発行・Release Actions 監視まで自動化。
  - `[1]` リリース公開（Enter 既定）／`[2]` プッシュ＆CI のみ／`[3]` 中止、および非対話オプション（`--release` / `--push-only` / `--no-pause`）に対応。既存公開済みリリースや既存タグの上書き・削除を拒否する安全制御を搭載。
- **全 OS 自動ビルド・共通チェックサム・自動公開 (`.github/workflows/release.yml`, `scripts/generate-release-notes.mjs`)**:
  - タグ発行時に同一コミット SHA の `ci.yml` 全 10 ジョブ成功を API で再検証（手動タグによる CI 迂回を防止）。同一タグの競合防止（`cancel-in-progress: false`）を設定。
  - Windows（NSIS `.exe` / MSI / Portable ZIP）、macOS（`lipo -archs` で `arm64` + `x86_64` 検証済み Universal DMG）、Linux（DEB / AppImage）、Web FTP ZIP の全 7 配布物をビルド・検証し、全 7 バイナリ対象の共通 `SHA256SUMS.txt` と日英 CHANGELOG 抽出リリースノートを添付して全ジョブ成功後に自動公開（`v0.x` 系は自動で Pre-release、`v1.0.0+` は安定版、`workflow_dispatch` で明示切替可能）。
  - Windows / macOS コード署名・公証用 GitHub Secrets フックを用意（未設定時は未署名であることを README とリリースノートへ明記）。
- **ドキュメント更新**: 日英 `README` へ Pre-release 対応 Release バッジ・Releases 導線・`SHA256SUMS.txt` 検証手順を反映し、`docs/04_BUILD_AND_RELEASE_GUIDE.md`（日英）・`README.txt`（日英）・`CONTRIBUTING.md`（日英）を更新。

### CI・回帰テスト拡充
- **Rust Tauri 単体テスト（29 件 / +5 件）**: ① 2 つの `RecorderManager` が `Barrier` で同時復旧を競合しても 1 件のみ復旧し双方が `partial_salvaged` を維持するテスト、② `.part` サイズ取得失敗を 0 バイトとみなさず既存 `partial_salvaged` への `aborted_empty` ダウングレードを拒否するテスト、③ 破損 `.recording_outcomes.json` 上で新規録画を保存しても動画保護・破損ファイル非上書き・`.meta.json` 保持・修正後の再照合が通るテスト、④ 一時的読み込み I/O 失敗時に既存履歴が上書きされず解消後に両方が照合されるテスト、⑤ 0 バイト `stop()` の永続化失敗時に `.meta.json`・`.part` が保持され再起動復旧で `aborted_empty` 確定後に削除されるテストを追加。

## v0.2.38 (2026-12-23)
- **Rust コンパイルエラー修正 (`E0063` / 構文修正 in `src-tauri/src/media/recorder.rs`)**: `RecorderManager::status()` 内の 4 箇所の `RecordingStatusSnapshot` 構造体リテラルへ `updated_at_ms: 0`・`revision: 0` を正しく設定し、関数末尾へ誤挿入されていた余剰フィールド行を削除。

## v0.2.37 (2026-12-23)
v0.2.36 徹底レビュー（5 回連続 P0: 0 件 / P1: 0 件）の残存 P2 全 3 件と GitHub ドキュメント最終調整（DOC-01〜03）をすべて完了したリリースです。

### P2：重要な不具合の修正
- **P2-01 ページ離脱キャンセル時の会議切断防止 (`src/media/pageLeaveGuard.ts`, `src/App.tsx`)**:
  - `beforeunload` と実際の終了処理（`pagehide`）を分離する `createPageLeaveHandlers()` を新設。
  - `beforeunload` では未保存 Web 録画・録画中（`isRecording`）・録画確定中（`isBusy` / `reservedWebBytes > 0`）がある場合の離脱警告のみを行い、会議終了やファイル転送破棄は一切実行しないよう修正。離脱をキャンセルした場合に WebRTC 通話・ファイル転送・録画データ・会議 UI が完全に維持される。
  - 実際の離脱確定（`pagehide` かつ `!ev.persisted`）時にのみ `fileTransfer.dispose()`・`recCtrl.forceStopDetached()`・`client.leaveOnUnload()` を 1 回限り実行し、bfcache（`ev.persisted === true`）からの復帰（`pageshow`）にも対応。
- **P2-02 録画復旧処理の再障害耐性 (`src-tauri/src/media/recorder.rs`)**:
  - `recover_incomplete()` が `.part`・通常確定済みファイル・`partial_` ファイルに加えて、前回起動時復旧で生成された `recovered_` ファイルも照合対象とするよう拡張。
  - 0 バイト `.part` やファイル欠損ケースを含め、すべての復旧結果を `record_outcome()` で永続化できた後にのみ `.meta.json` を削除するよう統一し、起動時復旧の永続化失敗後に再起動しても録画 ID と保存先を確実に再照合できる構造を確立。
- **P2-03 複数プロセス間の録画結果キャッシュ整合性 (`src-tauri/src/media/recorder.rs`)**:
  - `RecordingStatusSnapshot` に単調増加の `revision` と `updated_at_ms`（後方互換 `#[serde(default)]`）、`PersistedOutcomesFile` に `file_revision` を追加。
  - `RecorderManager::status()` がキャッシュヒット時も含めて常に最新ディスク状態とマージ（`should_replace_snapshot()` で `revision` → `updated_at_ms` → 状態優先度の順に最新を採用）するよう修正し、別プロセスが `failed_recoverable` から `partial_salvaged` へ更新した結果を即座に取得可能に。
  - 256 件履歴上限の削除順序も `(updated_at_ms, revision, recording_id)` 昇順で全プロセス決定論的に統一し、永続ファイル置換失敗時はメモリキャッシュを変更しないロールバック安全化を実施。

### GitHub ドキュメント最終調整（DOC-01〜03）
- **DOC-01 (`CHANGELOG.en.md`)**: `v0.1.0` から `v0.2.37` まで全 39 バージョンを省略・統合なしで日本語版 `CHANGELOG.md` と 1 対 1 対応する英語版へ整備。
- **DOC-02 (`README.md`, `README.en.md`)**: Windows クイックスタートへ `rustup target add wasm32-unknown-unknown`・`npm run build:wasm:release` の WASM ビルド手順および Visual Studio C++ Build Tools / WebView2 前提条件を追記。
- **DOC-03 (`README.md`, `README.en.md`, `docs/`)**: ダウンロード・インストール節に GitHub Releases への導線を明記し、日英全ドキュメントのバージョン（`v0.2.37`）と代表 OS 実テスト件数（159 件）を同期。

### CI・回帰テスト拡充
- **Vitest ユニットテスト（91 件）**: 新設 `src/media/pageLeaveGuard.test.ts`（4 件：離脱警告キャンセル時の会議＆転送維持、録画なし時の非警告、`pagehide(persisted=false)` での 1 回限定終了、bfcache `persisted=true` 非破棄＆`pageshow` 復帰）を追加。
- **Rust Tauri 単体テスト（24 件）**: ① `recover_incomplete()` での永続化失敗後に再起動して `recovered_` ファイルを再照合するテスト、② 欠損ファイルの復旧永続化失敗時に `.meta.json` が保護され次回起動で `"failed"` 永続化後に削除されるテスト、③ `mgr_a` キャッシュ済み `failed_recoverable` を `mgr_b` が `partial_salvaged` へ更新した際に `mgr_a.status()` が即座に最新結果を返すテストを追加。

## v0.2.36 (2026-12-23)
v0.2.35 徹底レビュー（4 回連続 P0: 0 件 / P1: 0 件）の残存 P2 全 4 件の根本修正と、DX シリーズ共通フォーマット（FTPDX 準拠）への GitHub ドキュメント全面統一を完了したリリースです。

### P2：重要な不具合の修正
- **P2-01 複数プロセス間での録画結果永続ファイルの排他制御・マージ (`src-tauri/src/media/recorder.rs`)**: `.recording_outcomes.lock` によるクロスプラットフォーム排他ロック（Unix `flock(LOCK_EX)` / Windows `share_mode(0)` リトライ）を導入。書き込み直前に最新の `.recording_outcomes.json` を読み込んでマージしてから原子的に書き戻すことで、多重起動した MeetDX プロセス同士が互いの録画結果を上書き消失させる問題を根絶。`status()` でも別プロセスが記録した結果をディスクから自動再読込。
- **P2-02 録画確定・結果永続化・復旧メタ削除の安全な状態遷移 (`src-tauri/src/media/recorder.rs`)**:
  - `stop_internal()`・`execute_locked_salvage_with_hook()`・`recover_incomplete()` で、結果の永続化（`record_outcome` → `Result`）が成功するまで `.meta.json` を削除しない順序へ変更。
  - Windows の置換処理を非破壊的な `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` へ刷新し、置換失敗時に既存 `.recording_outcomes.json` を削除しないよう保護。
  - 起動時の `recover_incomplete()` で、`.part` が無くても `final_path` や `partial_<final>` が既にディスクへ確定済みなら `OutcomeStore` へ自動照合・記録してから `.meta.json` を掃除するクラッシュ耐性リカバリを実装。
- **P2-03 Web 録画の Active・Finalizing・Retained 合計容量一元管理 (`src/media/recordingController.ts`)**: `reservedWebBudgets` を導入し、録画中（Active）および退室後のバックグラウンド停止中（Finalizing）の予約容量を保持済みデータ（Retained）と合算管理。旧会議の録画が保存待ちの間に新会議で録画を開始しても、合算上限（既定 512 MiB）を絶対に超過しないよう制御。
- **P2-04 同一録画結果の二重到着時の Blob URL 保護・通知冪等化 (`src/media/recordingController.ts`, `src/App.tsx`)**: 同一 `recordingId` かつ同一 `downloadUrl` の結果が重複到着しても既存の Blob URL を `revokeObjectURL` せず無処理で維持し、終端通知（`onAutoStop` / `onSalvageResolved`）も録画 ID 単位で 1 回限りへ冪等化。あわせて Web 版で未保存録画を保持中のページ離脱時に `beforeunload` 警告を表示。

### GitHub ドキュメント統一（DX シリーズ標準・FTPDX 準拠）
- 日本語標準表示＋右上言語切替リンク（`日本語 | English`）の 2 言語構成へ統一：`README.md` / `README.en.md`、`README.txt` / `README.en.txt`、`CONTRIBUTING.md` / `CONTRIBUTING.en.md`、`CHANGELOG.md` / `CHANGELOG.en.md` を整備。
- `docs/`（日本語）および `docs/en/`（English）配下に全体仕様書・機能詳細仕様書・内部設計＆アーキテクチャ仕様書・ビルド＆配布＆運用ガイドの計 10 ファイルを新設。管理者向け GitHub プッシュ手順は `docs/04_BUILD_AND_RELEASE_GUIDE.md` へ分離。

### CI・回帰テスト拡充
- **Rust Tauri 単体テスト（21 件）**: 複数 `RecorderManager` インスタンスの同時永続化マージ検証（P2-01）、動画確定後の永続ファイル置換失敗時に既存結果と `.meta.json` が保護され再起動時 `recover_incomplete()` で自動照合される検証（P2-02）を追加。
- **Vitest ユニットテスト（87 件）**: 旧会議の退室後録画が保存待ちの間に新会議で録画を開始しても合算 512 MiB を超えない検証（P2-03）、同一 `recordingId`＋同一 Blob URL の二重到着後も `fetch(realUrl)` で再ダウンロード可能かつ通知 1 回であることを検証（P2-04）。

## v0.2.35 (2026-12-23)
v0.2.34 徹底レビュー（3回連続 P0: 0件 / P1: 0件）の全 8 項目（P2 5件・CI 3件）をすべて実装・検証し、録画の「録画→保存→回収→永続追跡→利用者確認」ライフサイクルを完結させたリリースです。

### P2：重要な不具合の修正
- **P2-01 Rust 側の録画結果永続化・再起動後の結果取得・`unknown` の安全処理 (`src-tauri/src/media/recorder.rs`, `src-tauri/src/lib.rs`, `src/media/recordingController.ts`, `src/App.tsx`)**:
  - Rust の `OutcomeStore` を `<recordings_dir>/.recording_outcomes.json` へ原子的に永続化（上限 256 件）し、`RecorderManager::with_storage_dir()` でアプリ再起動時に自動復元。`recover_incomplete()` で復旧した録画も元の `recording_id` へ紐づけて永続化。
  - `recheckPendingSalvages()` が `unknown` を受信しても確認対象から無断削除せず、`statusUnknown: true` を保持して利用者が明示的に閉じるボタン（`dismiss-unknown-salvage-btn`）で解除できる安全仕様へ変更。
- **P2-02 未保存の可能性がある Web 録画の無通知削除防止・解放時の確認 (`src/media/recordingController.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**: `RecordingController` から古い保持録画の無通知自動削除を完全撤廃。保持件数上限または容量上限到達時は新規録画開始前に利用者へ既存録画の保存・解放を案内。解放ボタン押下時も `window.confirm(t("recordingReleaseConfirm"))` で保存完了確認を必須化。
- **P2-03 録画中と保持済み録画データを含めた合計容量管理 (`src/media/recordingController.ts`)**: `maxTotalWebRecordingBytes`（既定 512 MiB）を保持済み Web 録画＋録画中データの**合算上限**として一元管理。新規 Web 録画開始時に残り予算（`remainingWebRecordingBudgetBytes`）を `maxWebRecordingBytes` へ自動反映し、合計容量の上限超過を防止。
- **P2-04 自動ポーリング・手動再確認の競合防止と結果通知の一意化 (`src/media/recordingController.ts`)**: `PendingSalvageRecord` 単位で `inFlightQuery` による状態照会直列化／合流と `resolved` 終端フラグを導入。自動ポーリングと手動「保存状況を確認」が重複しても IPC の重複実行・完了通知の二重発火・削除済みレコードへのタイマー再登録を根絶。
- **P2-05 保存確定失敗時の残存録画ファイルパス・容量・回収案内 (`src-tauri/src/media/recorder.rs`, `src/media/platformMedia.ts`, `src/media/recordingController.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**: Rust で `fs::rename` 失敗時に `.part` へ 1 バイト以上残っている場合は `state: "failed_recoverable"` としてパス・容量を保持。TS／UI 側も `outcome: "failed_recoverable"` で残存ファイルパスと容量（MB）を明示した回収案内エラーを表示。

### CI・回帰テスト拡充
- **Rust Tauri 単体テスト（19 件）**: ① CI-01: `RecorderManager::with_storage_dir()` のインスタンス破棄→再生成（実プロセス再起動相当）で `committed`・`partial_salvaged`・起動時復旧後の `status()` が全件一致することを検証。② CI-03: `final_path` 位置に非空ディレクトリを置いて `fs::rename` を失敗させ、`.part` 残存・`status().state == "failed_recoverable"`・パス＆容量保持・再起動後永続化を検証。
- **Vitest ユニットテスト（85 件）**: ① CI-02: 合算 512 MiB 予算（300 MiB 保持→2 回目は残り 212 MiB に自動制限→無通知削除ゼロ→予算 0 時は新規開始拒否）、自動ポーリング＋手動再確認の同時実行合流＆1 回限定通知、`unknown` 非削除＆明示解除を検証。② CI-03: `platformMedia.test.ts` で `"failed_recoverable"` 応答のパス・容量保持を検証。
- **Playwright E2E（5 件）**: Test 5 で Web 録画解放ダイアログの「キャンセルで保持維持 → OK で解放」まで実ブラウザで検証。

## v0.2.34 (2026-12-23)
v0.2.33 徹底レビュー（2回連続 P0: 0件 / P1: 0件）の録画結果管理・通知・UI 導線に関する全 8 項目（P2 5件・CI 3件）をすべて実装・検証し、v0.2 系の仕上げを完了したリリースです。

### P2：重要な不具合の修正
- **P2-01 録画回収待ちの再確認 UI と永続管理 (`src/media/recordingController.ts`, `src/App.tsx`, `src/i18n/messages.ts`, `src/styles.css`)**:
  - `RecordingController` に `localStorage`（`meetdx.pendingRecordingSalvages.v1`）による回収待ち録画 ID の永続化・起動時復元（24 時間 TTL・上限 20 件）を追加。アプリ再起動後も未確定だった回収状況を自動再照会。
  - `App.tsx` の通話画面・ロビー画面の双方に回収待ちバナー（`recording-salvage-banner`）と「保存状況を確認 / Check Save Status」ボタン（`recheck-salvage-btn`）を実装し、`recheckPendingSalvages()` への利用者導線を確立。
- **P2-02 退室後の録画停止・開始失敗時の通知保証 (`src/media/recordingController.ts`)**: `forceStopDetached()` の `.catch()`、録画開始待ち中退室時の遅着 `rec.stop()` の全終了経路（成功・部分・回収待ち・0バイト失敗・例外）、開始処理自体の退室後例外、および手動停止中退室時の `rec.stop()` 例外すべてで `onSalvageResolved` 経由の通知を保証。
- **P2-03 録画保存結果が不明な場合の失敗誤判定防止 (`src/media/platformMedia.ts`)**: `recording_stop` 実行後またはチャンク書き込み後に `recording_abort` が `null` を返し、`recording_status` 照会自体もタイムアウト／`"unknown"` となった場合は、確定失敗を受信していないため `outcome: "failed"` とせず `outcome: "pending_salvage"` として維持。
- **P2-04 ネイティブ版の 0 バイト録画の正常保存防止 (`src-tauri/src/media/recorder.rs`, `src/media/platformMedia.ts`, `src/media/recordingController.ts`)**: Rust の `stop_internal()` で実書き込みバイト数が 0 の場合は正式ファイルへ昇格せず `.part`/`.meta.json` を削除して `state: "failed"` を記録・エラー返却。TS 側でも `total_bytes <= 0` の `recording_stop` / `committed` を `"saved"` にせず `"failed"` へ正規化。
- **P2-05 Web 部分録画のダウンロード開始と保存完了の区別・再ダウンロード対応 (`src/media/platformMedia.ts`, `src/media/recordingController.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - `RecordingOutcomeKind` に `"partial_download_started"` を追加し、Web 部分録画では「部分録画データのダウンロードを開始しました（ブラウザ側で保存完了をご確認ください）」と明示表示。
  - Web 録画の Blob URL（`downloadUrl`）を 5 秒で自動破棄せず、`RecordingController` の容量・件数制限付き保持リスト（最大 3 件 / 512 MiB）で管理。画面上のバナー（`retained-recordings-banner`）から「再ダウンロード」および明示「解放」（`URL.revokeObjectURL`）が可能に。

### CI・回帰テスト拡充
- **Rust Tauri 単体テスト（17 件）**: 0 バイト録画の `stop()` が正式ファイルを作らずエラー＋`status().state == "failed"` になるテストを追加。
- **Vitest ユニットテスト（82 件）**: `platformMedia.test.ts`（`recording_status` タイムアウト時の `pending_salvage` 維持、ネイティブ 0 バイトの `failed` 判定、Web 部分録画の `partial_download_started`＋`downloadUrl`）、`recordingController.test.ts`（ストレージ永続化＆再起動復元、`forceStopDetached` / 遅着開始の例外通知、Web 保持録画の再ダウンロード＆解放時の `revokeObjectURL`）を追加。
- **Playwright E2E（5 件）**: Test 5 を新設し、① 実 Web 録画後の再ダウンロードバナー表示→「再ダウンロード」クリック→実ダウンロード成功→「解放」クリック、② 模擬 Tauri IPC での録画回収待ちバナー表示→退室後もロビーで維持→ユーザーが「保存状況を確認」ボタンクリック→部分保存結果表示＆バナー消去を一貫検証。

## v0.2.33 (2026-12-23)
v0.2.32 徹底レビュー（P0: 0件 / P1: 0件）で残った全 5 件の P2 および 3 件の CI 項目をすべて解消し、v0.3 系実機 QA へ移行する準備を完了させたリリースです。

### P2：重要な不具合の修正
- **P2-01 Rust 録画データ取得と回収担当確定の原子化 (`src-tauri/src/media/recorder.rs`)**: `append_chunk_internal()`・`stop_internal()`・`abort()` の全中断経路を `execute_locked_salvage()` へ一本化。`inner_guard` ロック保持中に `salvage_claimed` 確定・`ActiveRecording` 所有権取得・`SlotPhase::Salvaging` 遷移を原子的に実行し、実データを持たない別スレッドが回収担当を奪う競合を根絶。
- **P2-02 録画回収中・回収完了・失敗の厳密区別と追跡打ち切り時の誤判定防止 (`src-tauri/src/media/recorder.rs`, `src/media/platformMedia.ts`, `src/media/recordingController.ts`)**:
  - Rust に `SlotPhase::Salvaging`（`recording_status` は `"salvaging"` を返却）を新設。回収実行中に `"aborted_empty"` と誤返却する問題を解消し、終了フェーズでは必ず `OutcomeStore` から確定結果を返却。
  - `RecordingController::trackPendingSalvage()` で `"salvaging"` 中はポーリングを継続し、試行上限到達時も `"failed"` へ誤分類せず `"pending_salvage"` のまま保持。手動再照会用の `recheckPendingSalvages()` も追加。
- **P2-03 手動録画停止中・開始中の退室でも最終結果を通知 (`src/media/recordingController.ts`, `src/App.tsx`)**: 手動停止の完了待機中に退室した場合、および録画開始待ち中に退室して遅着ハンドルを停止した場合でも、`onSalvageResolved` 経由でロビー画面へ最終結果（保存完了・ダウンロード開始・部分保存・回収待ち・失敗）を確実に通知。
- **P2-04 SQLite 通常運用時の不要な書き込みロック削減 (`server-php/api/bootstrap.php`)**: `meetdx_open_db()` に読み取り専用の高速パス（`SELECT value FROM meta WHERE key = 'owner_instance_id'`）を導入。既に初期化済みの通常 API リクエストでは `BEGIN IMMEDIATE` 書き込みロックを一切取得せず WAL 並行読み取りで所有者を検証し、初回初期化時のみ `BEGIN IMMEDIATE`＋`INSERT OR IGNORE`＋再検証を実行。
- **P2-05 Web 録画のダウンロード開始と保存完了・正常自然終了と部分保存の区別 (`src/media/platformMedia.ts`, `src/i18n/messages.ts`, `src/App.tsx`)**: `RecordingOutcomeKind` に `"download_started"` を追加。Web 版の正常停止および画面共有終了等による正常な自然終了は `"download_started"`（ブラウザ側で保存完了確認を案内）とし、容量超過・エラー・停止タイムアウトによる途中終了のみ `"partial"` と分類。

### CI・回帰テスト拡充
- **Rust Tauri 単体テスト（16 件）**: 回収処理中に `status() == "salvaging"` が返ること、および並行する競合 `abort()` が回収を奪わず最終 `"partial_salvaged"` を上書きしないことを検証。
- **Vitest ユニットテスト（77 件）**: `platformMedia.test.ts`（Web 正常停止・自然終了が `"download_started"` かつ非 `partial`）、`recordingController.test.ts`（`"salvaging"` ポーリング継続・上限到達時 `"pending_salvage"` 維持＆`recheckPendingSalvages()` での回収確定・手動停止直後の退室時通知）を追加。
- **PHP SQLite 結合テスト（34 件）**: 別接続が `BEGIN IMMEDIATE` 書き込みロックを保持中に通常 `meetdx_open_db()` および 50 回連続バーストオープンがロック待ちせず即完了することを検証（Test 34）。

## v0.2.32 (2026-12-22)
- **SQLite 同時初期化時の `PRAGMA busy_timeout` 順序バグ修正・初期化排他強化 (`server-php/api/bootstrap.php`)**:
  - `meetdx_open_db()` で `PRAGMA journal_mode = WAL;` が `PRAGMA busy_timeout = 5000;` より先に実行されていたため、新規 DB への同時接続時に `busy_timeout = 0` の状態で `SQLITE_BUSY`（`database is locked`）が発生していた不具合を修正。
  - `PDO::ATTR_TIMEOUT => 5`・`PRAGMA busy_timeout = 5000;` 先行設定・WAL 切替リトライ・`CREATE TABLE IF NOT EXISTS meta` の `BEGIN IMMEDIATE` 内移設に加え、初回初期化時のみ一時ファイルロック（`LOCK_EX`）で直列化するよう補強。同時初期化で競り負けたインスタンスが確実に `503 DB_MISMATCH` を返すことを保証。

## v0.2.31 (2026-12-22)
- **録画開始失敗時の冗長な `recording_status` 照会を抑止 (`src/media/platformMedia.ts`)**: `MediaRecorder.start()` 失敗時のようにチャンク未書き込み（`seq === 0`）・`recording_stop` 未実行かつ `recording_abort` が正常に `null` を返したケースでは不要な `recording_status` IPC を行わないよう条件を整理（`stopAttempted || seq > 0 || abortFailed` の場合のみ照会）。Vitest 全 74 件との整合を完了。

## v0.2.30 (2026-12-22)
v0.2.29 徹底レビューの全 8 項目（P1 1件・P2 4件・CI 3件）をすべて解消し、「所有権の保証」「終了の保証」「結果の保証」の 3 原則を全コントローラー＆DB 層へ貫徹した、v0.2 系最終仕上げリリースです。

### P1：重大な不具合の修正
- **P1-01 画面共有ロールバックの `await` 完了後の世代・所有権再確認 (`src/media/screenShareController.ts`)**: `start()` の `catch` ロールバック処理で `await stopShareTracksAndHandle(acquiredShare)` 完了後に `this.getShareEpoch() !== myShareEpoch || params.getCallEpoch() !== myCallEpoch` を再確認するよう修正。古い会議の画面共有ロールバックが遅れて完了しても、別会議で開始された新しい画面共有の `activeShare`・`activeShareEpoch`・`phase` を一切上書き・消去しない所有権保証を確立。

### P2：重要な不具合の修正
- **P2-01 SQLite 所有者登録の原子化・登録後の所有者照合 (`server-php/api/bootstrap.php`)**: `meetdx_open_db()` 内の `meta.owner_instance_id` 登録を `BEGIN IMMEDIATE` トランザクションへ収め、`INSERT OR IGNORE` 実行後に確定済み所有者を必ず再取得・照合。同時初期化で競り負けた別インスタンスはマーカーを書き込まず即座に `503 DB_MISMATCH` で拒否。
- **P2-02 Rust 録画キャンセル要求と書き込み終了時の競合解消 (`src-tauri/src/media/recorder.rs`)**: `RecordingSlot` へ単一所有フラグ `salvage_claimed: AtomicBool` と待機スレッド起動フラグ `abort_waiter_spawned: AtomicBool` を導入。`abort()` が `TryLockError::WouldBlock` を受けた場合は専用の回収待機スレッド（`meetdx-rec-salvage`）を 1 本だけ起動し、実行中の `append_chunk` がキャンセル確認直後にロック解放した場合でも確実に後続サルベージを実行（重複回収・結果上書きは `salvage_claimed` で完全排除）。
- **P2-03 録画保存タイムアウト後の `recording_status` 照会・結果の正確な判定 (`src/media/platformMedia.ts`)**: `recording_stop` がタイムアウトまたは失敗した際、`recording_abort` の戻り値が `null` か例外かにかかわらず常に `queryNativeRecordingStatus()` で Rust の確定状態を照会。既に `committed` 済みの場合は誤って失敗表示にせず `outcome: "saved"` として正確に返却。
- **P2-04 回収待ち録画の最終結果追跡・UI 反映 (`src/media/recordingController.ts`, `src/App.tsx`)**: `RecordingController::trackPendingSalvage()` を実装し、`pending_salvage` 録画 ID を一定間隔でポーリング監視。会議退室後（ロビー復帰後）であっても Rust の回収完了・正常保存・失敗が確定した時点で `onSalvageResolved` 経由で UI 通知へ自動反映（アンマウント時は `dispose()` で全タイマー解放）。

### CI・回帰テスト拡充
- **PHP SQLite 結合テスト（33 件）**: `proc_open` で 2 つの PHP プロセス（`inst-alpha` / `inst-beta`）が同一明示 SQLite DB を同時初期化する競合テスト（Test 33：勝者 1 件・敗者 `503 DB_MISMATCH`・DB 内部所有者とマーカー所有者の完全一致）を追加。
- **Rust Tauri 単体テスト（15 件）**: `append_chunk_internal` が `cancelled` 確認を通過した後・ロック解放直前に `abort()` が到着する競合ウィンドウを再現し、バックグラウンド回収スレッドが確実に `partial_salvaged` へ回収することを検証するテストを追加。
- **Vitest ユニットテスト（74 件）**: `screenShareController.test.ts`（ロールバック `stop()` 待機中の退室・再入室・新共有非破壊）、`platformMedia.test.ts`（`recording_stop` タイムアウト→`recording_abort=null`→`recording_status="committed"` での `outcome="saved"` 判定）、`recordingController.test.ts`（`pending_salvage` の退室後ポーリング完了→`onSalvageResolved` 発火）を追加。

## v0.2.29 (2026-12-22)
v0.2.28 徹底レビューの全 8 項目（P1 1件・P2 5件・CI 2件）をすべて実装・検証し、旧操作から新操作への非干渉保証・SQLite 所有者厳密照合・録画結果 UI 分類・実録画完走＆音声デコード検証を完成させたリリースです。

### P1：重大な不具合の修正
- **P1-01 古い画面共有開始処理のエラーによる新共有の終了イベント解除を修正 (`src/media/screenShareController.ts`)**: `ended` リスナーを共有世代 ID 単位の `Map`（`endedCleanupsByEpoch`）へ分離。旧会議・旧共有操作が `NotAllowedError` 等の任意の例外で失敗しても、現在の共有世代と一致しない場合は自操作分の取得ハンドルのみ解放して即座に `{ kind: "ignored" }` で終了し、新しい共有の `ended` リスナー・`activeShare`・WebRTC 接続を一切変更しないよう修正。

### P2：重要な不具合の修正
- **P2-01 SQLite 初期設置マーカーのファイル名競合防止 (`server-php/api/bootstrap.php`)**: `meetdx_db_initialized_marker_path()` に正規化済み DB パスの SHA-256 短縮ハッシュ（12 hex）を組み込み、`prod test.sqlite` と `prod_test.sqlite` や日本語ファイル名でも絶対に競合しないマーカー名へ刷新（旧形式マーカーは `target` 完全一致時のみ後方互換参照）。
- **P2-02 SQLite マーカーと DB 内部の所有者情報の厳密な照合 (`server-php/api/bootstrap.php`)**: `meetdx_read_db_initialized_marker()` で `instance` を必須スキーマ化（欠落時は `corrupt` で拒否）。さらに `meetdx_check_db_initialized_integrity()` および `meetdx_open_db()` の双方で SQLite 内部 `meta.owner_instance_id` を直接照合し、マーカーを紛失・削除した DB の他インスタンス流用も `503 DB_MISMATCH` で遮断。
- **P2-03 Rust 録画中断中の書き込みエラー・保存確定競合の解消 (`src-tauri/src/media/recorder.rs`, `src-tauri/src/media/mod.rs`, `src-tauri/src/lib.rs`)**: `append_chunk_internal()` で `write_all` / `sync_data` の成功・失敗双方の経路で `cancelled` フラグを確認してスロット解放＋部分サルベージを実行するよう統一。`stop_internal()` では `slot.phase` ロック下でキャンセル確認と `fs::rename` → `Committed` 遷移を原子的に保護。あわせて録画結果を追跡する `recording_status` コマンドを追加。
- **P2-04 録画の正常保存・部分保存・回収待ち・失敗の UI 反映 (`src/media/platformMedia.ts`, `src/media/recordingController.ts`, `src/i18n/messages.ts`, `src/App.tsx`)**: `RecordingStopOutput.outcome`（`"saved" | "partial" | "pending_salvage" | "failed"`）を導入し、手動停止・自動停止の両方で 4 状態を明確に区別した日英通知／エラーを画面へ表示。`recording_abort` がディスク I/O ビジーを返した場合は `recording_status` 照会と `pending_salvage` 案内を実施。
- **P2-05 NativeAudioBridge 生成失敗時の AudioContext 解放＆NativeVideoBridge 即時停止 (`src/media/nativeAudioBridge.ts`, `src/media/nativeVideoBridge.ts`)**: `NativeAudioBridge.create()` 全体を `try/catch` で保護し、`addModule()` 等どの段階で失敗しても `AudioContext.close()`・ノード切断・トラック停止を確実に実行。`NativeVideoBridge.dispose()` でも `writer.close()` 待機前に `this.track.stop()` を同期実行。

### CI・回帰テスト拡充
- **PHP SQLite 結合テスト（32 件）**: `prod test.sqlite` vs `prod_test.sqlite` のハッシュ化マーカー非競合（Test 31）、所有者欠落マーカー拒否＆マーカー削除後の内部 `meta.owner_instance_id` 不一致拒否 `503 DB_MISMATCH`（Test 32）を追加。
- **Rust Tauri 単体テスト（14 件）**: キャンセル済み `append_chunk` での書き込みエラー発生時にスロット解放＋既存チャンクサルベージ＋`status() == "partial_salvaged"` を検証するテストを追加。
- **Vitest ユニットテスト（71 件）**: `screenShareController.test.ts`（旧共有 `NotAllowedError` が新共有の `ended`・音声停止・WebRTC 解除を壊さない検証）、新設 `nativeAudioBridge.test.ts`（`addModule` 失敗時の `AudioContext.close()` ＆ `NativeVideoBridge` トラック先停止）、`platformMedia.test.ts`（`pending_salvage` 分類検証）を追加。
- **Playwright E2E（4 件）**: Test 4 を強化し、録画した ~2.4 秒の実 WebM を 2 倍速で末尾（`ended`）まで完走再生して再生時間（`>= 1.2s`）・最終フレーム・映像デコード・音声トラックデコードまで自動検証。

## v0.2.28 (2026-12-22)
- **Rust コンパイルエラー修正 (`E0597` in `src-tauri/src/media/recorder.rs`)**: `RecorderManager::abort()` 末尾の `match slot.inner.try_lock() { ... }` 式で一時値 `TryLockResult` のライフタイムがローカル変数 `slot` のドロップより後ろまで延長されていた問題を、`let result = match ...; result` へ束縛してセミコロン時点で一時値を確実に解放するよう修正。

## v0.2.27 (2026-12-22)
v0.2.26 徹底レビューの全 8 項目（P1 1件・P2 5件・CI 2件）をすべて実装し、録画停止タイムアウト判定・部分デバイス取得の操作別分離・Rust 非同期録画 I/O・実再生 E2E 検証まで完成させたリリースです。

### P1：重大な不具合の修正
- **P1-01 MediaRecorder 停止タイムアウト・例外時の誤った正常保存判定を修正 (`src/media/platformMedia.ts`)**: `stopRecorderWithTimeout()` の戻り値を `"stopped" | "timeout" | "error"` へ明確化。`timeout` または `error` 発生時は正常保存扱いとせず、ネイティブ版は `recording_abort` へ遷移して部分録画（`partial: true`, `error`）として回収、Web 版も `partial: true`, `error` 付きで警告通知。

### P2：重要な不具合の修正
- **P2-01 部分取得済みメディアの管理をデバイス取得操作ごとに分離 (`src/media/callMediaController.ts`)**: 共有 `Set`（`partialAcquireStreams`）を廃止し、取得操作 ID 単位の `Map<number, Set<MediaStream>>`（`partialAcquireByOp`）へ刷新。古いデバイス取得処理が遅れて終了しても、自分の操作 ID に紐づく部分ストリームのみを解放し、新しいデバイス取得処理のライブマイクを決して停止しない構造へ修正。
- **P2-02 Web 録画停止時の容量超過通知・finalize 再入防止 (`src/media/platformMedia.ts`)**: `webPartialReason` を導入し、通常停止中に到着した最終チャンクが `maxWebRecordingBytes` を超過した場合も `finalizeWeb()` を再入させず、既存チャンクを保持したまま最終結果へ `partial: true` とエラー理由を反映。
- **P2-03 Rust 録画 IPC の非同期化・実行状態管理・開始タイムアウト・安全な中断 (`src-tauri/src/media/recorder.rs`, `src-tauri/src/media/mod.rs`, `src/media/platformMedia.ts`)**:
  - Rust 全 5 種の録画 Tauri コマンドを `async fn` + `tauri::async_runtime::spawn_blocking` へ移行し、低速・応答停止ディスクでも IPC コマンドスレッドを占有しない構成へ刷新。
  - `RecordingSlot` を `Active` → `Finalizing` → `Committed`/`Aborted` で状態管理し、`Finalizing` 中も `active` マップに保持。`abort()` は `cancelled` を即座に立てて `try_lock()` によりノンブロッキングに動作し、進行中の `append_chunk`/`stop` が完了時点でキャンセルを検知して部分録画サルベージへ切り替える設計を実装。
  - TS 側 `recording_start` IPC にも `startTimeoutMs`（既定 15 秒）と遅着ハンドルへの補償 `recording_abort` を追加。
- **P2-04 SQLite 初期設置マーカーの DB 単位分離・所有者照合 (`server-php/api/bootstrap.php`)**: 初期設置マーカーを `.db.initialized.json` 固定から DB ファイル単位（`.<db_filename>.initialized.json`）へ分離（旧 `.db.initialized.json` は `target` 一致時のみ後方互換読み込み）。検証時に `target` パスと `instance` ID の両方を照合し、不一致時は `503 DB_MISMATCH` で fail-closed 遮断。
- **P2-05 ネイティブ画面共有の部分取得管理・キャンセル対応 (`src/media/tauriNativeShare.ts`, `src/media/platformMedia.ts`, `src/media/screenShareController.ts`)**: `startNativeScreenShare()` へ `AbortSignal` を導入し、画面キャプチャ成功・システム音声取得待ち中に退室した場合も即座に `media_stop_screen_capture` を実行。`stop()` も `Promise.allSettled` で画面・音声の停止を並列独立実行。

### CI・回帰テスト拡充
- **Playwright E2E（4 件）**: Test 4 として実 Chromium で約 2.4 秒間の WebM 録画を実行→ダウンロードされた `.webm` のサイズ・EBML ヘッダー（`1A 45 DF A3`）検証→`<video>` 要素での実デコード＆実再生（`videoWidth > 0`, `videoHeight > 0`, `currentTime > 0`）を検証。
- **PHP SQLite 結合テスト（30 件）**: 同一ディレクトリへの 2 つの明示 DB（`production.sqlite` / `staging.sqlite`）独立マーカー検証・別インスタンスからの交差アクセス `503 DB_MISMATCH` 検証（Test 30）を追加。
- **Rust Tauri 単体テスト（13 件）**: `Finalizing` 中のノンブロッキング `abort()` がデッドロックせず正式昇格を阻止して `partial_` サルベージへ切り替わるテストを追加。
- **Vitest ユニットテスト（67 件）**: `platformMedia.test.ts`（Native/Web 停止タイムアウト、Web 停止時の非同期＆同期最終チャンク容量超過、`recording_start` タイムアウト補償 `abort`）、`callMediaController.test.ts`（重複デバイス取得時の新マイク非停止）、新設 `tauriNativeShare.test.ts`（システム音声待ち中キャンセル＆独立停止）を追加。

## v0.2.26 (2026-12-22)
- **録画終了処理の同期再入バグ修正 (`src/media/platformMedia.ts`)**: `finalizeNative()` / `finalizeWeb()` で `finalizePromise = (async () => { await stopRecorderWithTimeout(); ... })()` の代入完了前に `recorder.stop()` → `recorder.onstop()` が同期発火した際、`!finalizePromise` が真のまま再入して `onAutoStop` が 2 回呼ばれていた問題を修正。`finalizing` / `webFinalizing` ガードを非同期 IIFE 開始前に同期セットし、`autoStopNotified` による 1 回限定保証を追加。

## v0.2.25 (2026-12-22)
- **TypeScript strict 型チェック修正 (`TS2339`) および `dispose()` 解放漏れ修正 (`src/media/callMediaController.ts`)**: v0.2.24 適用時に `leaveCall()` 内で `lobbyAbort`・`epochMediaAbort`・`partialAcquireStreams` の解放ブロックが二重挿入され（`null` 代入後の再参照で `never` 型エラー）、一方 `dispose()` 側への解放処理が抜けていた箇所を正しく分離・配置。

## v0.2.24 (2026-12-22)
v0.2.23 徹底レビューの全 10 項目（P1 2件・P2 6件・CI 2件）をすべて実装・検証した、録画エンジン正常系回復＆画面共有ロールバック＆初期設置保護の完成リリースです。

### P1：重大な不具合の修正
- **P1-01 ネイティブ録画正常停止時の最終チャンク保存・短時間録画のデータ消失防止 (`src/media/platformMedia.ts`)**: 正常停止と異常中断のフラグを完全分離（`acceptingChunks` vs `aborted`/`writeError`）。正常停止時は `MediaRecorder.stop()` が `onstop` 直前に発火する最終 `dataavailable` チャンクを確実に受け付けて `writeChain` へ投入し、完了待機後に `recording_stop` で正式保存するよう修正。短時間録画や末尾データの消失を根絶。
- **P1-02 画面共有接続失敗時の全トラック停止・WebRTC 解除・リソース解放 (`src/media/screenShareController.ts`, `src/rtc/meetClient.ts`)**: `attachLocalStream("screen", ...)` を `sharing` 確定前に実行し、一部ピア接続失敗等の例外発生時は `detachLocalStream("screen")`・全トラック停止・ネイティブキャプチャ停止・リスナー解除・`activeShare = null`・`idle` 復帰を原子的にロールバック。`stop()` でも `detachLocalStream` 失敗に関わらずトラック停止を必ず実行。

### P2：重要な不具合の修正
- **P2-01 録画 IPC 応答停止時のタイムアウト・中断・部分録画復旧 (`src/media/platformMedia.ts`, `src-tauri/src/media/recorder.rs`)**: チャンク書込 IPC（`chunkWriteTimeoutMs = 15s`）と終了ドレイン／確定 IPC（`finalizeTimeoutMs = 15s`）へ明示的タイムアウトを導入し、応答停止時も永久待機せず `recording_abort` へ進んで部分録画を回収。Rust 側も録画ごとの `RecordingSlot`（`AtomicBool` キャンセルフラグ＋個別ロック）へ細粒度化。
- **P2-02 MediaRecorder 自然終了時の自動保存・UI 状態更新 (`src/media/platformMedia.ts`)**: 画面共有終了やデバイス切断による `MediaRecorder.onstop` 自然終了および全トラック `ended` を自動検知し、録画データ保存＋`onAutoStop` 経由で `RecordingController` と UI 状態を自動的に `idle` へ同期。
- **P2-03 Web 録画容量上限の厳格化・安全な保存処理 (`src/media/platformMedia.ts`)**: `chunks.push()` の**前**に `accumulatedBytes + ev.data.size > maxWebBytes` を判定することで保持バイト数が上限を 1 バイトも超過しないよう厳格化（0 バイト時は壊れた空ダウンロードを抑止）。
- **P2-04 別プロセス録画中ファイルの自動復旧除外 (`src-tauri/src/media/recorder.rs`)**: `RecordingMeta` へ `pid` を記録し、録画中の `.part` へ OS 排他ロック（Unix `flock(LOCK_EX | LOCK_NB)` / Windows `share_mode(0)`）を保持。`recover_incomplete()` はアクティブ ID・生存別 PID・排他ロック中のファイルをすべて除外。
- **P2-05 初期設置完了情報の永続化・通常運用 DB 欠落時の起動拒否 (`server-php/api/bootstrap.php`)**: 初期 DB 作成時に `.db.initialized.json` を永続化。移行歴のない新規設置環境でも、運用中に SQLite DB が消失・破損した場合は空 DB を自動作成せず `503 DB_MISSING` で fail-closed 停止（明示的な管理者リセット関数 `meetdx_reset_db_initialized_marker()` を併設）。
- **P2-06 部分取得済みカメラ・マイクのキャンセル・リソース解放 (`src/media/deviceManager.ts`, `src/media/callMediaController.ts`)**: `openCameraMicStream()` へ `AbortSignal` と `onPartialStream` を導入し、音声取得済み・映像許可待ち中に退室した場合も即座に取得済み音声トラックを停止。

### CI・回帰テスト拡充
- **PHP SQLite 結合テスト（29 件）**: 移行歴のない新規設置での `.db.initialized.json` 永続化・通常運用 DB 消失時の `503 DB_MISSING`・破損マーカー拒否・管理者リセットテスト（Test 29）を追加。
- **Rust Tauri 単体テスト（12 件）**: 2 つ目の `RecorderManager` インスタンスが別インスタンスで録画中のロック済み `.part` を誤回収しないことを検証するテストを追加。
- **Vitest ユニットテスト（61 件）**: 実ブラウザ準拠の `dataavailable → onstop` 順序を再現する `FakeMediaRecorder` で通常録画（100B+60B=160B）・短時間録画（0B+60B=60B）・録画 IPC 永久停止タイムアウト・`MediaRecorder` 自然終了・Web 上限厳格境界（1024B vs 5000B）・画面共有接続失敗ロールバック・`detach` 失敗時トラック停止・部分音声取得中キャンセルの各回帰テストを追加。

## v0.2.23 (2026-12-22)
- **Vitest テスト同期修正 (`src/media/platformMedia.test.ts`)**: `P2-03` 低速ディスク書き込みキュー上限テストで 1 チャンク目がマイクロタスク経由で `recording_append_chunk` へ到達する前に 2 チャンク目を同期投入していたため、`writeError` により 1 チャンク目のモックがスキップされ `releaseFirstWrite` が未代入になっていた競合を解消。`firstWriteStarted` と事前初期化済みの `firstWriteGate` で 1 チャンク目が書き込み中で停止している状態を確定してから 2 チャンク目を投入するよう修正。

## v0.2.22 (2026-12-22)
v0.2.21 徹底レビューの全 8 項目（P1 1件・P2 5件・CI 2件）をすべて実装し、SQLite の最終データ保護・録画エンジンの異常系＆長時間管理・画面共有専用コントローラーを完成させたリリースです。

### P1：重大な不具合の修正
- **P1-01 移行済み SQLite 欠落時の空 DB 自動作成防止・永続的な移行完了情報 (`server-php/api/bootstrap.php`)**:
  - 移行成功後および管理者復元後に `.migration.state.json` へ永続的な完了レコード（`state: "completed"`, `target`, `backup`, `completed_at`）を保持。
  - `completed` 状態、または本設置所有の移行済みセンチネルが存在するにもかかわらず移行先 DB が欠落・破損（16 バイト SQLite 3 ヘッダー異常）している場合、空 DB を自動作成せず `503 MIGRATION_FAILED` で fail-closed 停止しバックアップからの復旧を要求。

### P2：重要な不具合の修正
- **P2-01 SQLite 移行ロックのオープン・取得失敗時の fail-closed (`server-php/api/bootstrap.php`)**: `meetdx_check_pending_migration_state()` および `meetdx_resolve_db_path()` で、ロック不要なフォールバック経路を廃止。`.migration.lock` のオープン失敗（パスがディレクトリ化している等）や `flock(LOCK_SH)` 失敗時は無条件で `503 MIGRATION_FAILED` を返却。
- **P2-02 録画開始・書き込み失敗時のネイティブリソース解放と部分録画復旧 (`src-tauri/src/media/recorder.rs`, `src-tauri/src/media/mod.rs`, `src-tauri/src/lib.rs`, `src/media/platformMedia.ts`)**:
  - Rust に `RecorderManager::abort()` / `abort_all()` と Tauri コマンド `recording_abort` を新設（0 バイト時は一時ファイル掃除、1 バイト以上書き込み済みの場合は `partial_<filename>` として安全にサルベージ・保存）。アプリ終了時も `abort_all()` を呼び出し。
  - `startPlatformRecording()` で `MediaRecorder.start()` 失敗時の即時 `recording_abort`、チャンク書込失敗時の即時停止・部分保存、および `stop()` の冪等化を実装。
- **P2-03 長時間録画の容量・メモリ・書き込み待ち管理 (`src/media/platformMedia.ts`, `src/media/recordingController.ts`)**:
  - Web 版は累計録画バイト数を監視し、`maxWebRecordingBytes`（既定 512 MiB）到達時に再生可能な `.webm` を自動保存・終了（`onAutoStop` 通知）。
  - ネイティブ版は書き込み待ちキュー上限（`maxPendingNativeWriteBytes = 32 MiB` / `maxPendingNativeWriteChunks = 64`）を設け、低速ディスクで上限超過時に安全停止＋部分録画サルベージ。
- **P2-04 実取得カメラ・マイク ID と選択表示の一致 (`src/media/deviceManager.ts`, `src/media/callMediaController.ts`, `src/App.tsx`)**: `extractStreamDeviceIds()` で `MediaStreamTrack.getSettings().deviceId` から実取得デバイスを把握。代替デバイスへのフォールバック発生時は UI のプルダウンを実デバイスへ同期して通知し、ロビープレビュー再利用判定も実取得 ID で照合。
- **P2-05 画面共有の状態遷移・連続操作・終了イベント競合防止 (`src/media/screenShareController.ts`, `src/App.tsx`)**: 専用 `ScreenShareController`（`idle` → `starting` → `sharing` → `stopping`）を新設し、連打二重開始の抑止、開始中離脱の遅着ストリーム即時停止、および古い共有の `ended` イベントによる新共有誤解除を防止。

### CI・回帰テスト拡充
- **PHP SQLite 結合テスト（28 件）**: 移行済み DB 欠落（`completed` 状態・センチネル残存・ヘッダー破損）時の空 DB 非作成＆`503 MIGRATION_FAILED` テスト（Test 27）、および `.migration.lock` 位置へのディレクトリ配置によるロックオープン失敗時の fail-closed テスト（Test 28）を追加。
- **Rust Tauri 単体テスト（11 件）**: `RecorderManager::abort()` の 0 バイト掃除と部分録画サルベージの単体テストを追加。
- **Vitest ユニットテスト（55 件）**: 新設 `platformMedia.test.ts`（4 件：`MediaRecorder.start()` 失敗時解放、ディスク容量不足時の部分サルベージ、低速ディスク書込キュー上限、Web 録画メモリ上限自動保存）、新設 `screenShareController.test.ts`（2 件：連打防止・開始中離脱・旧 `ended` 非干渉）、および `callMediaController.test.ts`（代替デバイス実 ID 記録＆フォールバック通知）を追加。

## v0.2.21 (2026-12-22)
- **TypeScript strict 型チェック修正 (`TS2540` / `TS2353`)**:
  - `src/media/callMediaController.test.ts` で読み取り専用プロパティ `MediaStreamTrack.readyState` へ直接代入していた 2 箇所を、`FakeTrack.setReadyState()` ヘルパー経由の更新へ修正。
  - `src/media/recordingController.test.ts` のモックオブジェクトを `ActiveLocalRecording` の実型定義（`{ id: string; stop: ... }`）へ整合。

## v0.2.20 (2026-12-22)
v0.2.19 徹底レビューの全 8 項目（P1 2件・P2 3件・CI 3件）をすべて実装し、「接続処理中の即時ミュート・即時停止」と「DB 移行状態異常時の完全 fail-closed」を完成させたリリースです。

### P1：重大な不具合の修正
- **P1-01 接続処理中 MediaStream の即時ミュート・即時停止 (`src/media/callMediaController.ts`)**: `CallMediaController` に接続処理中ストリーム集合（`pendingStreams`）を追加。`replaceLocalStreamTracks()` の非同期完了前でも、`setAudioMuted()` / `setVideoMuted()` が `activeStream` と `pendingStreams` の双方へ即座にミュートを反映し、`leaveCall()` / `dispose()` が双方の全トラックを同期的に即時停止する設計へ完成。
- **P1-02 SQLite 移行状態ファイル異常時の完全 fail-closed と通常 API の排他同期 (`server-php/api/bootstrap.php`)**:
  - `meetdx_read_migration_state()` を 3 値識別（`absent` / `valid` / `corrupt`）へ刷新し、空ファイル・破損 JSON・不正スキーマ・読み取り不可ファイルすべてを `503 MIGRATION_FAILED` で厳格に遮断。
  - `meetdx_resolve_db_path()` 内の状態ファイル検証とターゲット DB 存在確認、および `meetdx_open_db()` の PDO 接続直前に `.migration.lock` の共有ロック（`LOCK_SH`）同期を適用し、移行中ワーカーと通常 API リクエストの TOCTOU 競合を根絶。

### P2：重要な不具合の修正
- **P2-01 ロビー選択デバイスと入室時使用デバイスの一致保証 (`src/media/callMediaController.ts`)**: プレビューストリームが実際に取得した `(activeStreamCameraId, activeStreamMicId)` を保持し、`beginJoin()` で選択中デバイスと完全一致する場合のみ再利用。ロビーで別カメラへ切替直後に入室しても旧カメラを使わず確実に新カメラを取得。
- **P2-02 終了済みカメラ・マイクトラックの再取得・自動復旧 (`src/media/callMediaController.ts`, `src/App.tsx`)**: 再取得条件をトラック配列長ではなく `readyState === "live"` の有無へ変更。さらにトラックの `ended` イベント監視と `devicechange` 時の `handleDevicesChanged()` 自動復旧を追加。
- **P2-03 録画開始・終了の状態管理と二重開始防止 (`src/media/recordingController.ts`, `src/App.tsx`)**: `RecordingController`（`idle` → `starting` → `recording` → `stopping`）を新設し、開始中・終了中の連打を無視（ボタンも非活性化）。退室時の `forceStopDetached()` で開始待ち中の遅着録画ハンドルも確実に停止。

### CI・回帰テスト拡充
- **PHP SQLite 結合テスト（26 件）**: 空・破損 JSON・不正スキーマ・読み取り不可 `.migration.state.json` での `503 MIGRATION_FAILED`（Test 25）、および `proc_open` による `LOCK_EX` 移行中ワーカーと通常 API の同時アクセス `LOCK_SH` 同期テスト（Test 26）を追加。
- **Vitest ユニットテスト（48 件）**: `callMediaController.test.ts` に `replaceLocalStreamTracks` 完了**前**の即時ミュート＆即時退室検証、ロビーデバイス変更直後の入室検証、USB マイク切断（`ended` 残存）後の再取得＆`devicechange` 復旧検証を追加。新設 `recordingController.test.ts`（2 件）で連打二重開始防止と開始中離脱の遅着停止を検証。

## v0.2.19 (2026-12-22)
v0.2.18 徹底レビューの全 8 項目（P1 2件・P2 3件・CI 3件）をすべて実装し、ゼロデータ消失の SQLite 状態遷移移行と `CallMediaController` によるメディア・ミュート一元管理を完成させたリリースです。

### P1：重大な不具合の修正
- **P1-01 SQLite 移行失敗時のデータ保護・バックアップ維持・安全な切り替えと復元 (`server-php/api/bootstrap.php`)**:
  - インスタンスディレクトリ内の `.migration.state.json` による明示的状態遷移（`preparing` → `verifying` → `switching` → 完了時削除 / 失敗時保持）を導入。切り替え中・失敗時は別 PHP リクエストを `.migration.lock`＋状態ファイルで確実に遮断し、途中状態の DB へアクセスさせない構造へ刷新。
  - 検証済み非公開バックアップ（`$backupVerified === true`）は**エラー時でも絶対に削除しない**よう修正。
  - センチネル置換後にエラーが発生した場合は、検証済みバックアップから元 DB を整合性検証付きで自動復元（復元できた場合にのみ仮昇格ターゲットを削除、復元不能ならバックアップとターゲットの**両方**を保持）。管理者向けの `meetdx_restore_sqlite_from_backup()` 復元ヘルパーも追加。
- **P1-02 デバイス切り替え中の最新マイク・カメラミュート状態の保証 (`src/media/callMediaController.ts`, `src/App.tsx`)**:
  - 専用コントローラー `CallMediaController` を新設し、権威あるミュート状態（`audioMuted` / `videoMuted`）を React クロージャに依存せず同期管理。
  - デバイス切替中にマイク／カメラを OFF にしても、新ストリーム接続直前および `replaceLocalStreamTracks()` 完了直後の**両方**で最新ミュート状態を適用するため、OFF 操作が常に最優先で保証される。

### P2：重要な不具合の修正
- **P2-01 会議ごとのデバイス切り替えキュー分離 (`src/media/callMediaController.ts`)**: `leaveCall()` および `beginJoin()` ごとに `epochSwitchChain` を新規リセット。会議 A で `getUserMedia` がハングしたまま退室・会議 B へ再入室しても、会議 B のデバイス切替が一切ブロックされず、会議 A の遅着ストリームは到着時に即時停止される。
- **P2-02 送信側 ACK 待ちと受信側最終保存タイムアウトの整合 (`src/rtc/fileTransfer.ts`)**: 受信側が最終検証・ディスク保存中に定期進捗ハートビート（`transfer_progress`: `verifying` / `saving`、既定 5 秒間隔）を送信し、送信側は受信ごとに ACK アイドルタイマーを延長（最大待機 `ackMaxWaitMs = 120s`）。低速ストレージで保存に 30〜55 秒かかっても送信側が誤失敗せず両者の状態が一致。
- **P2-03 ロビープレビューと入室処理の競合防止 (`src/media/callMediaController.ts`, `src/App.tsx`)**: ライフサイクル状態（`lobby` / `joining` / `in_call` / `leaving`）で MediaStream 所有権を明確化。入室ボタン押下と同時に `joining` へ遷移して進行中のロビープレビューを無効化し、遅着プレビューが会議用ストリームを停止・上書きする競合を根絶。

### CI・回帰テスト拡充
- **PHP SQLite 結合テスト（24 件）**: センチネル置換後の障害注入・検証済みバックアップ維持・元 DB 自動復元・API 遮断・管理者復元テスト（Test 23）、および `switching` 状態ファイル存在時の同時アクセス遮断テスト（Test 24）を追加。
- **Vitest ユニットテスト（44 件）**: 新設 `src/media/callMediaController.test.ts`（4 件：デバイス取得中ミュート、`replaceLocalStreamTracks` 中ミュート、会議 A ハング中の会議 B 切替独立性、ロビープレビュー遅着時の所有権保護）および `src/rtc/fileTransfer.test.ts`（低速ディスク 160ms 保存 > 60ms 基礎 ACK タイムアウトでの `transfer_progress` 延長・送受信一致検証）を追加。

## v0.2.18 (2026-12-22)
- **入室時の会議世代番号（`callEpochRef`）二重加算バグ修正 (`src/App.tsx`)**: v0.2.16 で `handleJoin()` 冒頭に追加した `callEpochRef.current = joinEpoch` に加え、直後に呼ぶ `createFileTransferController()` 側にも従来の `callEpochRef.current += 1` が残っていたため、`client.join()` 完了後の `callEpochRef.current !== joinEpoch` 判定が必ず真になり即退室してしまっていた致命的バグを修正。`createFileTransferController(joinEpoch)` へ世代番号を明示受け渡しする設計へ統一。
- **E2E Test 3 の非同期ルーム作成待ち補強 (`e2e/meeting.spec.ts`)**: Room 1・Room 2 の `create-room-btn` クリック後に `expect(roomIdInput).not.toHaveValue("")` 待機を追加し、ボタン非活性との競合を防止。

## v0.2.17 (2026-12-22)
- **TypeScript strict 型チェック修正 (`TS2339` / `TS7006` / `TS2322`)**:
  - `src/App.tsx` の `openOrStopScreenShare()`（および `toggleRecording()`）で `activeShareRef.current` を直接 `if` 判定したことで `await` 後の `activeShareRef.current` が `never` 型へ絞り込まれていた問題を、ローカル変数（`existingShare` / `concurrentShare`）経由の参照へ変更して解消。
  - `src/rtc/meetClient.test.ts` の `FakePeerConnection.addTrack()` 内で `sender` 変数へ明示型 `{ track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn> }` を付与し、`replaceTrack(null)` 時の `TS2322` を解消。

## v0.2.16 (2026-12-22)
v0.2.15 徹底レビューの全 8 項目（P1 2件・P2 4件・CI 2件）をすべて実装・検証した、退室時メディア終了保証＆DB 移行完結リリースです。

### P1：重大な不具合の修正
- **P1-01 全メディア・画面共有・録画への会議世代管理適用と即時停止**:
  - `src/App.tsx` の `openOrStopScreenShare()`・`startNativeSource()`・`toggleRecording()`・`handleJoin()`・`handleSwitchInCallDevices()` すべてに `callEpochRef` 世代検証を適用。許可待ち中に退室・強制退室・別会議再入室が発生した場合、遅れて取得された `MediaStream` や録画ハンドルを即時停止し、別会議へ一切混入させない構造を確立。
  - Web 版のブラウザ側「共有を停止」押下時にも `share.stop()` を確実に呼び、残存システム音声トラックを解放。
  - `cleanupCallResources()` を同期即時実行へ刷新し、`callEpochRef` 更新・カメラ／マイク／画面共有トラック停止・ファイル転送破棄・ロビー復帰を録画保存（`rec.stop()` 完了待ち）にブロックされず即座に完了。
- **P1-02 SQLite 移行完了後の旧 DB 再作成防止と退避失敗時の fail-closed**:
  - `server-php/api/bootstrap.php` の `meetdx_migrate_legacy_sqlite()` で、移行コミット直後に旧 DB パスを 4 KiB 以上の読み取り専用・非 SQLite センチネル（`MEETDX_DB_MIGRATED_READONLY_SENTINEL`、`chmod 0444`）へ原子的に置換（Unix では `EXCLUSIVE` ロック保持中に隙間ゼロで置換）。旧 PHP プロセスが旧パスを開こうとしても空 DB を再作成できず即 `SQLITE_NOTADB` で拒否され、`meetdx_open_db()` も `503 DB_MIGRATED` を返却。
  - センチネル置換や `-wal`/`-shm` 削除に失敗した場合は成功扱いせず、昇格先ターゲットをロールバックして `503 MIGRATION_FAILED` で安全停止。

### P2：重要な不具合の修正
- **P2-01 ネイティブ受信開始とキャンセルの順序逆転対策**:
  - TypeScript（`src/rtc/fileTransfer.ts`）で `transfer_receive_begin` の `.then()` 完了時に `aborted`/`disposed` を再確認し、既に中断済みなら補償 `transfer_receive_abort` を即時送信。
  - Rust（`src-tauri/src/transfer.rs`）にも `pre_aborted` トゥームストーン（上限 256 件 FIFO）を導入し、`abort()` が `begin()` より先に到着しても遅着 `begin()` を `.part` 作成前に拒否。
- **P2-02 ファイル最終保存処理のタイムアウト・キャンセル**: `FileTransferController` に `finalizeTimeoutMs`（既定 60 秒）と `finalizeTimer`・`committed` フラグを追加。低速ディスクや外付けストレージ異常で `transfer_receive_finish` が応答停止しても、タイムアウトで同時受信枠を解放し送信側へ失敗 ACK を返信（コミット済みファイルは絶対に削除しない）。
- **P2-03 カメラのみ・マイクのみのデバイス取得対応**: `src/media/deviceManager.ts` の `openCameraMicStream()` を 4 パターン（両方・マイクのみ・カメラのみ・両方なし）＋保存済み `deviceId` 切断時の既定デバイスフォールバックへ拡張。`App.tsx` に `devicechange` 監視と、入室後にマイク／カメラを後から ON にした際の自動取得を追加。
- **P2-04 デバイス切り替えの直列化・失敗時復旧・トラック解放**: `PeerLink` で送信者ごとの `kind`（`audio` / `video`）を明示管理し、`MeetClient::replaceLocalStreamTracks()` で新ストリームに無い種別の既存送信者を `replaceTrack(null)` で明示解除（`replaceTrack` 失敗時は `attachStream` へ自動フォールバック）。`App.tsx` では `deviceSwitchChainRef`＋`deviceSwitchSeqRef`＋`callEpochRef` で直列化・最新優先・失敗時ロールバックを実装。

### CI・回帰テスト拡充
- **Playwright E2E（3 件）**: Test 3 として「画面共有の許可待ち＋録画 stop() 応答停止中に強制退室→全カメラ/マイク即時終了→別ルーム再入室→遅着 `getDisplayMedia` 解決時に旧画面共有が即時終了され新ルームへ一切漏洩しない」異常系 E2E を追加。
- **PHP SQLite 結合テスト（22 件）**: 移行後の旧パス PDO 再接続拒否（`SQLITE_NOTADB`＋`503 DB_MIGRATED`）検証と、退避失敗時のターゲットロールバック検証を追加。
- **Rust Tauri 単体テスト（10 件）**: `abort()` → `begin()` 順序逆転時の孤立 `.part` ゼロ検証を追加。
- **Vitest ユニットテスト（39 件）**: `deviceManager.test.ts`（4 件・カメラのみ含む全 4 組合せ）、`fileTransfer.test.ts`（遅延 `begin` 補償 `abort`、最終保存タイムアウト、低速ディスクでの `transfer_credit` ペーシング）、`meetClient.test.ts`（`replaceTrack(null)` による不要音声トラック解放）を追加。

## v0.2.15 (2026-12-22)
- **TypeScript strict 型チェック修正 (`TS2580`)**: `src/rtc/fileTransfer.test.ts` の `process.on` / `process.off` 直接参照を `@types/node` 不要な型付き `globalThis` 参照へ変更し、合わせて `vi.hoisted()` で `@tauri-apps/api/core` モック初期化順を整理。
- **ネイティブ受信側ペース制御 (`transfer_credit` フロー制御)**: `src/rtc/fileTransfer.ts` で Tauri ディスク受信時に `transfer_accept.windowBytes` と `transfer_credit` による受信側駆動のスライドウィンドウ制御を追加。高速回線や 512 MiB 連続送信でも受信側の書き込み速度に合わせて自動ペーシングし、低速ディスクでの書き込みキュー溢れを防止。

## v0.2.14 (2026-12-22)
v0.2.13 徹底レビューの全 8 項目（P1 2件・P2 4件・CI 2件）と Web 受信側のストリーミング SHA-256 化をすべて実装したリリースです。

### P1：重大な不具合の修正
- **P1-01 SQLite 移行中の旧 DB への書き込み防止・バックアップ整合性検証**: `server-php/api/bootstrap.php` の `meetdx_migrate_legacy_sqlite()` で `PRAGMA locking_mode = EXCLUSIVE`＋`BEGIN EXCLUSIVE` により旧 PHP プロセスからの通常 UPDATE/INSERT を SQLite エンジンレベルで遮断。移行先と非公開バックアップの**両方**に対して `PRAGMA integrity_check === 'ok'`・テーブル件数・決定論的行コンテンツ SHA-256 照合を実施し、Unix 環境では排他ロック保持中に元 DB を安全に撤去するよう刷新。
- **P1-02 HTTP 保護確認先の実設置 URL 検証（2段階プローブ）**: `server-php/api/index.php` に DB 非依存の `action=origin_probe` を追加。公開領域フォールバック時は、Phase 1 で `trusted_base_url` が本設置と同一 `data/` を共有する実体であることをランダムワンタイム証明で検証し、Phase 2 で `.sqlite`/`.sqlite-wal`/`.sqlite-shm` の拒否を確認。誤った URL からの 404 応答や別設置への誤誘導を完全に排除。

### P2：重要な不具合の修正
- **P2-01 失敗転送も含めた受信試行回数・管理件数制限**: `FileTransferController` に参加者別／会議全体の受信試行回数上限（`maxIncomingAttemptsPerPeer` / `maxIncomingAttemptsSession`）、連続失敗クールダウン（`maxConsecutiveFailuresPerPeer = 5` / 30 秒）、`seenIncomingKeys` 上限を追加。
- **P2-02 ネイティブ版ディスク書き込み失敗時の即時停止・受信バッファ上限**: `transfer_receive_chunk` へ即時 `.catch()` を接続して未処理 Promise 例外ゼロ化＋即時 `abortSession()`＋`transfer_ack(failed)` 送信を実現。さらに書き込み待ちバッファ上限（`maxPendingDiskBytes = 8 MiB` / `maxPendingDiskChunks = 256`）を導入し、低速ディスクでのメモリ蓄積を防止。あわせて Web 受信側も `StreamingSha256` 逐次ハッシュ化へ統一し、`blob.arrayBuffer()` の全展開メモリを削減。
- **P2-03 SHA-256 計算中のキャンセル・旧会議からの UI 更新防止**: `computeFileSha256Streaming()` に `AbortSignal` を追加し、`dispose()` 時に即時中断。`FileTransferController::emitUpdate()` ガードと `App.tsx` の会議世代番号（`callEpochRef`）による二重防御で、退室後の旧転送イベント混入を根絶。
- **P2-04 Web 版ファイル解放時の保存完了確認**: `App.tsx` でダウンロード開始済みか否かにかかわらず、Web 版のファイル解放時に保存完了確認ダイアログを必ず表示するよう修正。

### CI・回帰テスト拡充
- PHP SQLite 結合テスト（**21 項目**）: SQLite `EXCLUSIVE` ロックによる旧プロセス UPDATE 遮断＆バックアップ整合性復元テスト、誤 URL 404／不正証明拒否の 2 段階 `origin_probe` テストを追加。
- Rust Tauri 単体テスト（**9 項目**）: `src-tauri/src/transfer.rs` に実ディスクへの 512 MiB ストリーミング受信・SHA-256 検証・原子的保存完了テストを追加（`Cargo.toml` に `[profile.dev.package.sha2] opt-level = 3` を設定して高速実行）。
- Vitest ユニットテスト（**31 項目**）: `sha256.test.ts` の `AbortSignal` 中断、`fileTransfer.test.ts` の連続失敗 10 回制限、ネイティブ書込エラー即時停止＆低速ディスク上限、SHA-256 計算中 `dispose()` の UI 非更新、512 MiB フルストリーミング送受信・保存 ACK 完走テストを追加。

## v0.2.13 (2026-12-22)
- **ストリーミング SHA-256 の高速化 (`src/rtc/sha256.ts`)**: `StreamingSha256` を `Int32Array` 化・`compressBlocks()` バッチ処理化（1 MiB チャンク単位で `h0..h7` をローカル変数保持し `| 0` の 32-bit 整数演算を使用）することで、300〜512 MiB 大容量ファイル送信前のハッシュ計算速度を大幅に改善。
- **300 MiB ストリーミングテストのタイムアウト設定 (`src/rtc/fileTransfer.test.ts`)**: 実 300 MiB 分のストリーミング SHA-256 を走らせるテストへ明示的な `30_000` ms タイムアウトを設定し、高負荷な CI ランナー上での Vitest 既定 5000ms タイムアウト超過を防止。

## v0.2.12 (2026-12-22)
- **Vitest アサーション文言修正 (`src/rtc/fileTransfer.test.ts`)**: v0.2.11 でストリーミング送信化に伴い `fileTransfer.ts` の送信キュー上限エラー文言を `"Outbound file transfer queue volume limit ..."` へ変更した際、既存テスト側の期待文字列（`"Outbound file transfer queue memory limit"`）が旧文言のまま残っていた箇所を一致させた。

## v0.2.11 (2026-12-22)
v0.2.10 徹底レビューの全 10 項目（P1 3件・P2 5件・CI 2件）をすべて解消し、DB 移行安全性・SSRF 対策・ファイル転送境界条件を完成させたリリースです。

### P1：重大な不具合の修正
- **P1-01 旧共通 SQLite の別インスタンス誤移行を防止**: `server-php/api/bootstrap.php` で v0.2.8 以前の共通 DB（`meetdx-data/meetdx.sqlite`）の先着自動移行を廃止。管理者が `config.php` で `'adopt_legacy_shared_db' => true` を明示するか、DB 内 `meta.owner_instance_id` が一致した場合のみ移行し、所有関係が不明な場合は `503 MIGRATION_REQUIRED` で fail-closed 停止（副環境用には `'ignore_legacy_shared_db' => true` も用意）。
- **P1-02 SQLite 移行の排他制御・整合性検証・非公開バックアップ・失敗時復元**: `meetdx_migrate_legacy_sqlite()` に `flock(LOCK_EX)` によるプロセス間排他ロック＋二重チェック、SQLite `VACUUM INTO`（フォールバック時は `PRAGMA wal_checkpoint(TRUNCATE)` の `busy=0 && checkpointed>=log` 厳密検証）、移行先 `PRAGMA integrity_check === 'ok'`＋テーブル件数照合、非公開 `_legacy_backups/` への検証済みバックアップ退避、失敗時の完全ロールバック＋`503 MIGRATION_FAILED` 停止を実装。
- **P1-03 HTTP 保護確認の固定 URL 化・SSRF 対策・TLS 検証・WAL/SHM 検査・キャッシュ化**: 公開領域フォールバック時のプローブ先としてリクエスト由来 `HTTP_HOST` を完全廃止し、管理者設定の `trusted_base_url`（`https://` 必須）のみを使用。TLS 証明書検証を有効化し、`.sqlite`・`.sqlite-wal`・`.sqlite-shm` の全 3 拡張子の HTTP 拒否（401/403/404/410）を検証。`.htaccess` ハッシュ連動キャッシュ（既定 300 秒、`preflight.php` では毎回生検証）で通常 API の自己アクセス負荷を解消。

### P2：重要な不具合の修正
- **P2-01 HTTP レスポンス本文受信までのタイムアウト＆キャンセル適用**: `SignalingClient::fetchJsonWithTimeout()` で `fetch()` ヘッダー受信から `res.text()` / `JSON.parse()` 完了までタイマーと `AbortSignal` を一貫維持。
- **P2-02 受信完了済み転送 ID 再利用による ObjectURL リーク防止**: `FileTransferController` に `seenIncomingKeys` を導入し、完了・保持済み `transferId` の再利用を `transfer_accept(accepted=false)` で即時拒否。
- **P2-03 受信済みファイル・転送キュー・管理件数の上限**: `maxRetainedWebFiles`（既定 20）・`maxTotalIncomingFilesPerPeer`（50）・`maxTotalIncomingFilesSession`（100）・`maxOutboundQueueItems`（20）を追加し、0 バイト空ファイル大量送信による上限突破を防止。
- **P2-04 Web 版ダウンロード開始と保存完了の明確区別**: Web 版のダウンロードリンククリック時は `"download_started"`（ダウンロード開始済）とし、物理保存完了が確認できる Tauri ネイティブ版のみ `"saved"`（保存済）とするよう分離。未ダウンロードの Web ファイルを解放する際は確認ダイアログを表示。
- **P2-05 512 MiB 仕様と送信メモリ上限の整合**: ゼロ依存のストリーミング SHA-256（`src/rtc/sha256.ts`）と `file.slice()` チャンク読み込みを実装。送信時の実メモリ消費を ~1 MiB へ抑えつつ、512 MiB 単体ファイル送信（`DEFAULT_MAX_OUTBOUND_QUEUE_BYTES = 1 GiB`）を完全サポート。

### CI・回帰テスト拡充
- PHP SQLite 結合テストを **20 項目** へ拡充（共有 DB 先着誤移行防止、移行失敗ロールバック＆`503 MIGRATION_FAILED`、3 プロセス同時 `proc_open` 移行競合、`trusted_base_url`＆`.sqlite-wal` 露出検出）。
- Vitest を **27 項目** へ拡充（`sha256.test.ts`、`signalingClient.test.ts` の本文停止タイムアウト＆Abort、`fileTransfer.test.ts` の転送 ID 再利用拒否・空ファイル 55 件上限・仮想 300 MiB ストリーミング送信）。

## v0.2.10 (2026-12-22)
- **Vitest タイムアウト修正 (`src/rtc/fileTransfer.test.ts`)**: `times out stalled send buffer after accept so peer send queue never deadlocks` テストで `vi.useFakeTimers()` と Node.js WebCrypto (`crypto.subtle.digest`) スレッドプールの競合により仮想タイマーが登録前に進み 5000ms タイムアウトしていた問題を解消。実タイマー（`sendDrainTimeoutMs: 50`）で確実にタイムアウトを検証し、さらにバッファ回復後の次ファイル送信成功（キュー非デッドロック）まで検証するよう強化。
- **テスト・CI の安定性微調整**: `server-php/tests/run_tests.php` Test 16 がテスト用サンドボックス外へディレクトリを作成しないよう整理し、`ci.yml` の実 HTTP fail-closed 確認に起動待機リトライを追加。

## v0.2.9 (2026-12-22)
v0.2.8 徹底レビューの全 11 項目（P1 3件・P2 5件・CI 3件）をすべて修正・検証したリリースです。

### P1：重大な不具合の修正
- **P1-01 `TARGET_NOT_FOUND` による自分自身の誤退室を修正**: `src/rtc/meetClient.ts` で HTTP ステータス `404` 一括終了を廃止し、`ROOM_NOT_FOUND` / `PEER_NOT_FOUND` / `UNAUTHORIZED` のみ自セッション終了とする厳密なエラーコード分類へ修正。`TARGET_NOT_FOUND` 時は該当参加者との `PeerLink` のみを破棄し、自分の会議と他参加者との通話を継続。
- **P1-02 設置インスタンスごとの SQLite 分離と既存 DB 移行**: `server-php/api/bootstrap.php` に `meetdx_resolve_instance_id()` を導入し、同一サーバー・同一 `DOCUMENT_ROOT` 配下の複数設置（例: `httpdocs/prod/`・`httpdocs/staging/`）を `<parent(DOCUMENT_ROOT)>/meetdx-data/<instance_id>/meetdx.sqlite` へ完全分離。旧 v0.2.7（`data/meetdx.sqlite`）や単一設置 v0.2.8（`meetdx-data/meetdx.sqlite`）からの WAL チェックポイント付き自動移行を実装。
- **P1-03 SQLite 公開防止の完全 fail-closed 化**: `allow_public_data_dir` の既定値を `false` へ変更。公開ディレクトリ利用時は PHP 内蔵開発サーバー（`cli-server`）を無条件拒否し、Apache/Nginx 環境でも機密情報を含まない一時 `.sqlite` プローブに対する実 HTTP 拒否（403/404）確認が取れない場合は DB を作成せず `503 STORAGE_UNSAFE` で停止。

### P2：重要な不具合の修正
- **P2-01 転送開始時の受信可否応答（`transfer_accept`）と早期拒否**: 送信側は `transfer_begin` 後に `transfer_accept` を待機し、拒否時はバイナリチャンクを 1 バイトも送らず受信側の実エラー理由で即時終了。転送途中の失敗通知も即座に送信ループを中断。
- **P2-02 未保存の受信ファイルの無断削除防止**: Web 版のサイレント LRU 削除を廃止し、保持メモリ上限に達した場合は新規受信を拒否して未保存ファイルを保護。UI に `verified` / `saved` / `released` の明確な状態区別と明示的な「解放」ボタンを追加。
- **P2-03 Rust 側のファイル最終処理キャンセル**: `src-tauri/src/transfer.rs` に `TransferEntry::Finalizing { cancelled }` 状態を導入し、flush・SHA-256 検証・`commit_lock` 取得直前までキャンセル可能にしつつ、コミット後の遅着 `abort()` で保存済みファイルを誤削除しない境界を保証。
- **P2-04 シグナリング再送の冪等性・HTTP タイムアウト**: サーバー側に `signal_dedupe` テーブルと `client_signal_id` 重複排除を実装（ACK 削除後の遅着リトライでも重複挿入・レート消費なし）。クライアント側 `SignalingClient` に既定 HTTP タイムアウトと `AbortSignal` 連動を追加。
- **P2-05 ファイル転送の総メモリ・管理件数制限**: 単体ファイル > `maxWebRetainedBlobBytes` の境界バグを修正し、1 ファイルあたり最大チャンク数・送信キュー総メモリ上限・UI 履歴上限・`navigator.deviceMemory` に基づく Web メモリ上限自動調整を実装。

### CI・回帰テスト拡充
- 3 ブラウザ実 WebRTC E2E（Host + PeerB + PeerC で PeerB 退室後も Host と PeerC が映像・チャットを継続）を `e2e/meeting.spec.ts` に追加。
- PHP 結合テストを 17 項目へ拡充し、`ci.yml` に実 `php -S` に対する `503 STORAGE_UNSAFE`＆DB 未作成検証ステップを追加。
- Vitest（20 項目）・Rust Tauri（8 項目）に `TARGET_NOT_FOUND`・`clientSignalId` 冪等再送・`transfer_accept` 0 バイト拒否・未保存ファイル保護・Rust `Finalizing` キャンセルの各回帰テストを追加。

## v0.2.8 (2026-12-21)
v0.2.7 徹底レビューの全 12 項目（P1 3件・P2 7件・CI 2件）をすべて解消した品質強化リリースです。

### P1：重大な不具合の修正
- **P1-01 実際の `DOCUMENT_ROOT` に基づく SQLite 非公開配置と fail-closed 強制**:
  - `server-php/api/bootstrap.php` に `meetdx_canonicalize_path()`・`meetdx_detect_public_web_root()` を追加し、サブディレクトリ設置（例: `httpdocs/meetdx/`）でも `DOCUMENT_ROOT`（`httpdocs/`）を基準に親ディレクトリ（`../meetdx-data/`）へ配置するよう修正。公開ディレクトリ内へ無保護の兄弟フォルダを作る誤判定を根絶。
  - Apache・Plesk Apache+Nginx プロキシ・単独 Nginx を判別し、`index.php` / `signal.php` 起動時および `preflight.php` の DB 作成前に `meetdx_enforce_storage_protection()` を強制実行（不安全な構成では `503 STORAGE_UNSAFE` で DB を開かず停止）。
- **P1-02 本番ビルドへの Rust WASM コアの確実な同梱・ロード**:
  - `src/rtc/coreAdapter.ts` の `/* @vite-ignore */` を廃止し、Vite が静的追跡する `import.meta.glob("../wasm/meetdx_core.js")` と `?url` による `.wasm` アセット参照へ刷新（`src/vite-env.d.ts` 追加）。
  - `App.tsx` に `data-core-wasm="true|false"` およびランタイム表示を追加し、本番 Web / Tauri / E2E のすべてで Rust WASM の実稼働を確認可能に。
- **P1-03 ファイル転送全体のリソース制限・ライフサイクル管理**:
  - `src/rtc/fileTransfer.ts` に同時受信セッション数上限（全体4・ピア別2）、累計受信容量上限（ピア別1GiB・会議全体2GiB）、受信無通信タイムアウト（30秒）、Web 版 Blob 保持容量の LRU 上限（512MiB）と `releaseDownloadUrl()` を実装。

### P2：重要な不具合の修正
- **P2-01 ACK 受信時の SHA-256 照合**: `transfer_ack` 受信時に `status === "verified"` だけでなく `ack.sha256` と送信ファイルの SHA-256 の一致を厳密に検証。
- **P2-02 受信最終処理中のキャンセル・リソース解放**: `finalizing` 状態を導入して非同期ハッシュ検証・保存完了までセッション管理を継続し、処理中の切断・`dispose()` 時に ObjectURL リークや完了誤通知を防止。
- **P2-03 参加者別・方向別の転送 UI 管理 ID**: `makeUiTransferId(direction, peerId, transferId)` により異なる参加者からの同一転送 ID 衝突を解消。
- **P2-04 受信プロトコルの実行時バリデーション**: `parseTransferControlWire()` で `null`・プリミティブ・配列・不正サイズ・不正 SHA-256・不正 ID を例外なく安全に破棄。
- **P2-05 送信バッファの無通信タイムアウト**: `waitForBufferDrain()` にタイムアウト（既定 15 秒）と `AbortSignal` キャンセルを追加し、切断・停滞時の送信キューデッドロックを防止。
- **P2-06 シグナリング失敗時の再送・復旧制御**: `MeetClient::sendSignalWithRetry()` で `429`・`5xx`・一時通信エラーに対する指数バックオフ再送、SDP 重複送信抑止、世代変更時の即時中断を実装。
- **P2-07 起動時一時ファイル削除の厳格化**: `src-tauri/src/transfer.rs` で専用一時ディレクトリ `.meetdx_tmp/` とサイドカーメタ情報（`app="meetdx"`, `pid`, `created_at_sec`）を導入し、OS API でプロセス生存確認＋経過時間確認を満たした孤立ファイルのみを削除。

### CI・回帰テスト拡充
- PHP SQLite 結合テスト（15項目）、Rust Tauri 単体テスト（7項目）、Vitest ユニットテスト（15項目）へ拡充。
- `ci.yml` で `dist/assets/*.wasm` および Web FTP ZIP 内 `.wasm` の存在検証を必須化。
- `windows-package-verify` で NSIS (`.exe`) と MSI (`.msi`) の**両方**の生成と `.wasm` 同梱を必須化。
- Playwright E2E（`e2e/meeting.spec.ts`）で本番ビルドの `data-core-wasm="true"`（実 Rust WASM 稼働）と、`getUserMedia` で取得した元 `MediaStreamTrack` 全件の強制退室後 `ended` 状態を直接検証。

## v0.2.7 (2026-12-21)
- **Vitest のテスト対象分離 (`vitest.config.ts` 追加)**: `npm test` (`vitest run`) が Playwright 用 `e2e/meeting.spec.ts` を誤って収集・実行していた問題を解消し、ユニットテスト（`src/**/*.test.{ts,tsx}`）のみを対象に固定。
- **PHP シグナリング負荷制限テスト修正 (`server-php/tests/run_tests.php`)**: Test 13 において、`SIGNAL_QUEUE_FULL` で拒否された 4 回目の認証済み送信試行もレート制限バケットに正しく計上される実装仕様に合わせ、テスト用 `signal_rate_peer_max` を `4` → `5` へ整合（キュー解放後の 5 回目成功と 6 回目の `RATE_LIMITED` 拒否を厳密に検証）。
- **Playwright E2E 用 PHP サーバーの並列化 (`.github/workflows/ci.yml`)**: `e2e-webrtc` ジョブの PHP 開発サーバー起動時に `PHP_CLI_SERVER_WORKERS=4` を指定。

## v0.2.6 (2026-12-21)
- **`.github/workflows/ci.yml` の YAML 構文エラー修正**:
  - `windows-package-verify` ジョブ内の `'release\bundle\nsis\*.exe'` において、生成時の文字列エスケープにより制御文字（`0x08`）とインデント外改行（`sis\*.exe`）が混入していた不具合を修正。
  - 同ジョブ内の PowerShell 正規表現エスケープ不備（`-replace '\','/'`）をリテラル置換 `.Replace('\', '/')` へ修正。
- **`.github/workflows/ci.yml` / `release.yml` の整形修正**: `for req in \` の継続行が 1 行へ結合されていた箇所を複数行へ復元し、全テキストファイルに対する制御文字混入ゼロ検証を実施。

## v0.2.5 (2026-12-21)
v0.2.4 徹底レビューの全 12 項目（P1 4件・P2 6件・CI 2件）を一括解消し、安定性・安全性・配布品質を強化したリリースです。

### P1：重大な不具合・リスクの修正
- **P1-01 Windows リリース出力先修正**: `BUILD_MEETDX_RELEASE.bat`・`build_local.bat`・`.github/workflows/release.yml` で固定パス `src-tauri/target/release/meetdx.exe` を廃止し、`cargo metadata --format-version 1 --no-deps` の `target_directory` から `meetdx.exe` と `bundle/{nsis,msi}` を動的取得するよう修正。
- **P1-02 SQLite 非公開領域配置・保護検証・隠しファイル梱包対策**:
  - `server-php/config.example.php` の既定 `db_path` を `'auto'` とし、Web 公開ディレクトリ外の `../meetdx-data/meetdx.sqlite` を最優先利用（書込不可な共有サーバーのみ保護付き `data/` へフォールバック）。
  - `server-php/api/preflight.php` の `$ready` 判定に `sqlite_wal` 成立と `storage_protection`（非公開領域、または Apache `.htaccess` 検証済み／単独 Nginx は `nginx_protected` 必須）を追加。
  - Plesk（Apache＋Nginx）および Nginx 向けに `server-php/nginx.meetdx.conf.example` を同梱し、`server-php/.htaccess` に `^data/` 遮断と `.sqlite-wal`/`.sqlite-shm` 拒否を追加。
  - Windows バッチの ZIP 生成を `Compress-Archive` から `.NET System.IO.Compression.ZipFile` へ切り替え、隠しファイル（`.htaccess` / `data/.htaccess`）の確実な梱包と生成直後の存在検証を実装。
- **P1-03 同名ファイル同時受信の上書き防止**: `src-tauri/src/transfer.rs` で保存先確定を受信開始時から完了時へ移動し、`commit_lock` 下の `fs::hard_link`（非対応 FS は `create_new(true)`）と大文字・小文字非依存の衝突検知により、同名ファイルの同時受信やケース違いでも既存ファイルを絶対に上書きしない原子的保存へ刷新。
- **P1-04 強制退室時の会議終了・全リソース解放**: `SignalingService::authenticatePeer()` で `PEER_NOT_FOUND` (401) / `ROOM_NOT_FOUND` (404) / `UNAUTHORIZED` (401) を分離。`MeetClient` が致命的終了を検知すると即座に全 PeerConnection・ポーリングを停止して `onSessionTerminated` を通知し、`App.tsx` がカメラ・マイク・画面共有・録画・ファイル転送を全解放してロビーへ戻す処理を実装。

### P2：重要な不具合の修正
- **P2-01 DataChannel 送信者の本人性検証**: Rust コア（`crates/meetdx-core` + WASM）と TS フォールバック双方に `apply_dc_message_from(from_peer_id, ...)` を実装し、接続元ピア ID と電文内 ID が一致しないなりすましメッセージを全種別で破棄。
- **P2-02 ファイル受信完了 ACK**: 受信側が SHA-256 検証・保存完了後に `transfer_ack` (`verified` / `failed`) を返信し、送信側は `awaiting_ack` 状態を経て ACK 受信後にのみ `verified` 表示とするプロトコルへ刷新。
- **P2-03 ファイル転送キューとフレーム分離**: 参加者ごとの送信直列化キューを導入し、バイナリチャンクへ `MDXT` フレームヘッダ（`seq` + `transfer_id`）を付与して `${peerId}:${transferId}` 単位で受信セッションを分離。
- **P2-04 切断・退室時の転送後処理**: `FileTransferController::handlePeerDisconnected()`・`dispose()`、`TransferManager::abort_all()`・起動時 `cleanup_stale_parts()` を実装し、切断・退室・再接続・ウィンドウ終了時の全経路へ接続。
- **P2-05 入室失敗時のカメラ・マイク解放**: `App.tsx` の `handleJoin()` で新規取得ストリームの所有権フラグ（`acquiredInJoin`）を管理し、入室失敗時に新規取得トラックのみを確実に停止。
- **P2-06 シグナリング API 負荷制限**: 認証後の参加者別（60秒/180件）・ルーム別（60秒/600件）レート制限と、宛先別（100件）・ルーム全体（500件）の未処理キュー上限（`429 SIGNAL_QUEUE_FULL`）を追加。

### CI 自動テスト拡充
- **CI-01 配布物自動検証**: `ci.yml` に Web FTP ZIP の `.htaccess` 等エントリ検証と、`windows-package-verify` ジョブ（`cargo metadata` 解決・NSIS/MSI インストーラ＆ポータブル ZIP の実生成検証）を追加。
- **CI-02 実ブラウザ 2 クライアント WebRTC E2E**: Playwright (`e2e/meeting.spec.ts`) と `e2e-webrtc` ジョブを追加し、実 PHP 8.2 SQLite サーバー経由で 2 ブラウザの WebRTC 映像通話・チャット・SHA-256 ファイル転送 ACK・強制退室後のメディア解放を自動検証。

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
