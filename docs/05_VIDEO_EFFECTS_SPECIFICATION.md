# MeetDX 背景とエフェクト（Video Effects）実装仕様書 (v0.10.18)

## 1. 概要と基本原則

MeetDX v0.10.18 の「背景とエフェクト（Video Effects）」機能は、**背景ぼかし・バーチャル背景・クロマキー**の 3 種類の映像加工を、無料・オープンソースとして標準提供します。

* **学習済み AI 人物セグメンテーション（MediaPipe `ImageSegmenter` + `selfie_segmenter.tflite`）:** 肌色・中央楕円などの簡易推定を廃止し、Google MediaPipe Tasks Vision（Apache-2.0）の学習済み TFLite モデル（`selfie_segmenter_landscape.tflite` / `selfie_segmenter.tflite`）による人物分離を採用しました。GPU デリゲートを優先し、非対応環境ではローカル WASM CPU へ自動フォールバックします。
* **完全端末内ローカル処理・外部 CDN ゼロ:** WASM ランタイムと TFLite モデルはビルド時（`npm run prepare:models`）に `dist/models/mediapipe/` へ同梱され、実行時は `./models/mediapipe/` のみを参照します。外部 AI API・外部 CDN への通信は一切発生せず、完全閉域環境でも動作します。
* **未使用時のゼロ負荷＆クロマキー独立動作:** 背景効果が「なし」または「クロマキー」選択時は MediaPipe の動的インポート・初期化・推論を行いません。
* **厳格な Fail-Closed プライバシー保護（P1-01 / P1-02）:**
  * 背景効果が有効な状態で Canvas 非対応・`captureStream()` 失敗・モデル読込失敗・画像読込失敗・設定破損が発生した場合、加工前の元映像へフォールバックせず、`resolveSafeOutboundCameraStream()` によりプライバシー保護フレームまたは音声のみストリーム（映像トラック 0 本）へ切り替えて元映像の流出を防止します。
  * 現在使用中の独自背景画像には「使用中」バッジを表示し、個別削除・複数選択削除の双方をブロックします（削除操作だけで背景効果が解除されることはありません）。

---

## 2. 機能仕様

### 2-1. 背景ぼかし（Background Blur）
* 3 プリセット：**弱いぼかし（25%）** / **標準ぼかし（55%・推奨）** / **強いぼかし（88%）**＋詳細スライダー（`0〜100`）。
* 2 パス分離スライディングウィンドウ・ボックスぼかし＋学習済み人物マスクの時間方向 EMA 平滑化。

### 2-2. バーチャル背景（Virtual Background）
* アスペクト比維持 `cover` クロップ合成。
* **標準背景画像 12 種類（`public/backgrounds/*.webp`・MIT ライセンス・計 52.3 KiB）**を同梱。
* **独自背景画像:** JPEG / PNG / WebP（1 ファイル最大 20 MiB・最大 50 件、1920×1080 最適化）。デスクトップ版は `<data_dir>/backgrounds/`（ポータブル版追従）、Web 版は IndexedDB へローカル保存。

### 2-3. クロマキー（Chroma Key / Green Screen）
* AI モデルを一切読み込まない軽量 BT.601 YCbCr 色差キーイング。
* グリーン（既定）・ブルー・カスタム（カラーピッカー＋左右反転補正付きスポイト）、許容範囲・輪郭の滑らかさ・色かぶり除去・リセットに対応。

### 2-4. 送信保護・録画整合性・初期化タイムアウト（v0.10.18 強化）
* **初期化中の元映像即時遮断（P1-01）:** 通話中に「なし → エフェクト有効」へ切り替えた瞬間、AI モデル／WASM の初期化を待つ前に全参加者への元カメラ映像送出を即座に停止（音声のみストリームへ切替）し、最初の正常な加工済みフレームを確認してから加工映像を送出します。
* **送信トラック世代管理＆直列化（P1-02）:** `MeetClient` 内部にタグ別の世代管理・直列化キューと最終段の元カメラ映像遮断ガード（`cameraEffectsRequired` / `registerRawCameraStream`）を実装し、遅延した旧処理・部分失敗・遅着参加者・再接続経路での元映像流出を防止します。
* **モデル初期化タイムアウト＆リーク防止（P2-03）:** モジュール読込・WASM 初期化・GPU 作成・CPU 代替作成の各段階にタイムアウトと `AbortSignal` キャンセルを設け、タイムアウト／キャンセル後に遅延解決したモデルインスタンスも自動 `.close()` します。
* **モデル配布の完全性管理（P2-02）:** `scripts/mediapipe-model-manifest.json` により `@mediapipe/tasks-vision` を `0.10.188` 固定、モデル URL をバージョン `1` 固定（`/latest/` 廃止）、サイズ `250,177` バイト＋`TFL3`＋必須ピン留め SHA-256（`490e9ea734313e0de10fa0cd9e3c6133e36ea4db2b7a49bde9ef019f72796b8e`・未設定や不一致時は即座にビルド中止）および `LICENSE.txt` / `NOTICE.txt` / `MODEL_INTEGRITY.json` の同梱を実装しています。

### 2-5. 録画との整合性（P2-01）
* 背景効果有効状態で開始したカメラ録画では、録画中に別の背景画像・ぼかし強度・クロマキーへ切り替えても同一の加工済み出力トラック（`outCanvas`）へ即時反映されます。
* カメラ録画中の「なし ⇔ エフェクト有効」切替（生カメラトラックと加工トラックの切替）は、未加工映像の混入や録画中断を防ぐため明示的にロックし、録画停止後の変更を案内します（画面共有録画は影響を受けません）。

---

## 3. モデル・ライブラリ・素材ライセンス一覧

| 対象 | バージョン / 出典 | ライセンス | 配布方式・備考 |
| :--- | :--- | :--- | :--- |
| `@mediapipe/tasks-vision`（JS + WASM ランタイム） | `0.10.188`（Google MediaPipe Authors） | Apache-2.0 | ビルド時に `dist/models/mediapipe/wasm/` へローカル同梱（実行時 CDN 通信なし） |
| `selfie_segmenter_landscape.tflite`（フォールバック: `selfie_segmenter.tflite`） | Google MediaPipe Official Models | Apache-2.0 | ビルド時（`npm run prepare:models`）に `TFL3` 検証のうえ `dist/models/mediapipe/selfie_segmenter.tflite` へ同梱 |
| `public/backgrounds/*.webp`（12 枚） | MeetDX 内製オリジナル生成素材 | MIT | 商用利用・再配布可能 |
| `ChromaKey` / `BackgroundBlur` / `VideoCompositor` / `src-tauri/src/backgrounds.rs` | MeetDX 内製実装 | MIT | 追加外部通信なし |

---

## 4. プラットフォーム検証状況（未検証項目の明示）

| 環境 | 検証状況（v0.10.18） |
| :--- | :--- |
| **Ubuntu Linux + Chromium (Playwright CI)** | 外部インターネット遮断（`page.route` で非 localhost を全遮断）下での同梱 MediaPipe `selfie_segmenter.tflite` 読込・使用中画像削除ロック・受信側 `<video>` 画素検証を含む E2E を CI で自動実行 |
| **Windows / macOS / Linux 実機カメラ・3 OS 性能測定** | Rust 単体テストおよび配布ビルドは 3 OS CI で実行。実機カメラでの新旧人物分離映像比較、CPU・メモリ・FPS の実測値は未計測 |
| **Firefox / Safari / モバイルブラウザ実機** | 標準 Web API 互換設計だが、各実機ブラウザでの長時間検証は未実施 |


---

*v0.10.18 の境界高精細化・外見補正・低照度補正・オートフレーミング・音声 4 モード制御の詳細は [08_MEDIA_QUALITY_V080_SPECIFICATION.md](08_MEDIA_QUALITY_V080_SPECIFICATION.md) を参照してください。*
