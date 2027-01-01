# MeetDX v0.10.15 映像・音声品質向上仕様書（Media Quality）

## 1. 概要と v0.7.30 残存修正
MeetDX v0.10.15 は、v0.7.30 レビュー指摘（FIX-01: M30-01 / FIX-02: N30-01 / C30-01 分離対応）を解消しつつ、映像・音声品質を端末内処理（外部 AI API / CDN 不要）で大幅に向上させるリリースです。

* **FIX-01（M30-01）:** 非管理者の新旧混在復元における旧版失敗を `failedPeers` に記録し、`settleOutboundRestoreBatch()` で収束させることで、未完了の新版相手への定期再送を継続。
* **FIX-02（N30-01）:** `DetachedOverflowArchiveEntry.ownedSpillSegments` を未回収 `pendingSpillSegments` から分離し、部分回収→別項目保存→後日保存／破棄の全経路で所有キーを漏れなく清掃。
* **C30-01（分離対応）:** `loadDetachedOverflowArchivesWithStatus()` で `loaded` / `empty` / `read_failed` を区別し、初回読込失敗時に空配列で既存インデックスを上書きしないよう保護。

## 2. 共通メディア合成契約（`src/media/mediaComposer.ts`）
* `rawCapture`・`effectiveVideo`・`effectiveMic`・用途別合成ストリーム（送信／録画）を明確に分離し、全 publish 入口および録画スナップショット・会議全体録画で **有効マイク最大 1 本** と背景保護 fail-closed を一貫適用。

## 3. 映像パイプライン（V-01〜V-04 / PERF-01）
* **V-01 境界高精細化:** 面積平均縮小（`downsampleRgbaAreaAverage`）、バイリニア float 信頼度抽出（早期二値化緩和＋`profile.temporalAlpha` 反映）、原画像ガイド Joint Bilateral 境界補正、前景エッジ色デコンタミ、マスク重み付き正規化畳み込み背景ぼかし（halo 抑制）。
* **V-02 外見補正:** `FaceTracker`（共有ローカル MediaPipe `FaceLandmarker` 設計、顔識別・特徴保存なし）による目・眉・口元保護付きバイラテラル平滑化（初期 OFF、ON 時 30/100、強度 0 は無加工）。
* **V-03 低照度補正:** `off` / `auto` / `manual`（初期 OFF）。前景重み付き輝度推定＋EMA 時間平滑化（脈動抑制）＋ハイライト肩付きトーンカーブ。仮想背景画像やクロマ判定前の色には適用しない。
* **V-04 オートフレーミング:** 初期 OFF、最大 1.5x。未クロップ原画像から検出し、deadband・hysteresis・速度上限で滑らかに追従。複数顔・顔消失時は全画角へ安全復帰。映像とマスクへ同一 crop 変換を適用し、クロマキースポイトは鏡像・レターボックス・crop 逆変換を実施。
* **PERF-01:** 段階別処理時間（capture / personInfer / faceInfer / composite）、p50/p95、drop 数、実適用 tier・縮退理由を計測。負荷時は装飾頻度→解像度/fps を段階調整し、背景保護を解除しない。

## 4. 音声処理（A-01 / UX-01）
* **4 モード制御:** `auto`（初期・推奨）/ `standard` / `strong` / `off` を `deviceManager.ts` / `MicAudioProcessor.ts` / `public/worklets/mdxa-rnnoise-processor.js` で制御。`echoCancellation` は維持。
* **二重処理防止:** `strong` / `auto` でローカル RNNoise WASM を使用する際は native `noiseSuppression: false` を要求・確認し、無効化不可／確認不可／WASM 未同梱時は `standard` へ正直に縮退して理由を表示（ノイズゲート代用なし）。
* **会議前マイクテスト（UX-01）:** 会議前に明示操作で 5 秒（上限 10 秒）ローカル録音・試聴。サーバー／peer 送信なし、常時モニターなし、終了・破棄・入室時に Blob / Object URL を解放。

## 5. 未同梱バイナリおよびビルド環境側での確定事項
* **MediaPipe Face Landmarker `.task`** および **Xiph RNNoise WASM (`public/models/audio/rnnoise.wasm`)** は、本ステージング環境では外部ダウンロード・Emscripten コンパイル不可のため**ダミーバイナリや架空ハッシュを同梱していません**。`scripts/build-rnnoise-wasm.sh`・`scripts/audio-assets-manifest.json`・`scripts/prepare-mediapipe-assets.mjs` の形式別検証（`TFL3` / `.task` ZIP / `.wasm`）を使い、ビルド環境で固定コミット・正確なサイズ・SHA-256 を確定してください。
