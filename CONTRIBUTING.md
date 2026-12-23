<p align="right">
  <b>日本語</b> | <a href="./CONTRIBUTING.en.md">English</a>
</p>

# MeetDX へのコントリビューション

MeetDX の開発にご関心をお寄せいただきありがとうございます。バグ報告、機能改善提案、ドキュメント改善、テスト追加、翻訳の提供など、あらゆる貢献を歓迎します。

---

## 開発環境

MeetDX は以下の技術スタックで構成されています。

| コンポーネント | 技術・バージョン要件 |
| :--- | :--- |
| **コアロジック（WASM / ネイティブ共通）** | Rust (stable), `wasm32-unknown-unknown`, `wasm-pack` |
| **デスクトップアプリ** | Tauri v2 (`src-tauri/`) |
| **フロントエンド UI / WebRTC** | TypeScript 5.7, React 19, Vite 6, Vitest 3, Playwright |
| **シグナリングサーバー** | PHP 8.2 以上（`pdo_sqlite`, `sqlite3`, `mbstring`）, SQLite WAL |
| **Linux デスクトップビルド依存** | `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `xdg-utils` |

---

## ローカルビルド・テスト手順

1. リポジトリをフォーク＆クローンし、依存パッケージを導入します。
   ```bash
   git clone https://github.com/<your-account>/meetdx.git
   cd meetdx
   npm install
   ```
2. Rust WASM コアをビルドし、型チェック・全自動テストを実行します。
   ```bash
   # Rust Core (meetdx-core)
   cargo clippy -p meetdx-core --all-targets -- -D warnings
   cargo test -p meetdx-core --all-features

   # Rust Desktop (src-tauri)
   cargo test --manifest-path src-tauri/Cargo.toml --lib

   # マニフェスト・ドキュメント整合性チェック + WASM + TypeScript + Vitest
   node scripts/verify-release-metadata.mjs
   npm run build:wasm:release
   npm run typecheck
   npm test

   # PHP 構文検査 + SQLite 結合テスト
   find server-php -name '*.php' -print0 | xargs -0 -n1 php -l
   php server-php/tests/run_tests.php
   ```
3. Playwright WebRTC E2E テストを実行する場合（Chromium 導入済み環境）:
   ```bash
   npm run build
   PHP_CLI_SERVER_WORKERS=4 php -S 127.0.0.1:8080 -t server-php &
   npm run preview &
   npm run test:e2e
   ```
   Windows 環境では `test_all.bat` で Rust / WASM / TypeScript / PHP のテストを一括実行できます。

---

## 新しい言語・翻訳の提供方法

MeetDX は FTPDX と同じ仕様の **外部 JSON 言語ファイル読み込み** に対応しています（標準の日本語 `ja`・英語 `en` は `src/i18n/messages.ts` に内蔵）。

新しい言語をすぐ試す・翻訳を提供する場合は、以下の手順で作成できます。

1. MeetDX 画面右上の言語ドロップダウンから **「言語テンプレートを出力 (JSON)...」** を実行します（デスクトップ版は `<data_dir>/languages/template.json` へ出力、Web 版は JSON をダウンロード）。
2. `code`（例: `"ko"`, `"zh-cn"`, `"fr"`）と `name`（例: `"한국어"`）を書き換え、`strings` 配下の文言を翻訳します。
3. 言語メニューの **「言語ファイルを追加 (JSON)...」** から読み込むか、デスクトップ版の **「言語フォルダを開く」** で開いたフォルダへ `<code>.json` を配置して **「言語リストを再読込」** を実行すると即座に反映されます。
4. 内蔵翻訳（`ja` / `en`）の改善や新しい翻訳ファイルの提供は Pull Request でお送りください。`npm run typecheck`・`npm test`・`cargo test` の通過を確認してください。

---

## プルリクエストの流れ

1. `main` ブランチからトピックブランチを作成します（例: `fix/recording-recovery`）。
2. 変更内容に対応する単体テスト・結合テストまたは E2E テストを追加・更新します。
3. 上記のローカルテスト（`typecheck`, `npm test`, `cargo test`, `php server-php/tests/run_tests.php`）がすべて通過することを確認します。
4. 日本語ドキュメントまたは英語ドキュメントに影響する仕様変更を行った場合は、日英両方のドキュメントを同期更新してください。
5. 変更理由・影響範囲・検証結果を明記して Pull Request を作成してください。GitHub Actions（`ci.yml` 全 10 ジョブ）の成功がマージ基準です。

---

## セキュリティ・認証情報に関する注意

以下の機密情報・実データは**絶対にリポジトリへコミットしないでください**。

- `server-php/config.php`（本番サーバー設定・CORS 設定・`trusted_base_url`）
- coturn / TURN サーバーの `shared_secret` や認証資格情報
- 会議セッショントークン、ホストシークレット、ルームパスコード
- 実運用の SQLite データベースファイル（`.sqlite` / `-wal` / `-shm`）、バックアップファイル、`.migration.state.json`
- 個人のローカル録画ファイル（`.webm` / `.mp4` / `.part` / `.meta.json` / `.recording_outcomes.json`）や送受信ファイル
- コード署名証明書・秘密鍵・API キー・GitHub トークン

脆弱性を発見した場合は、公開 Issue へ詳細を記載する前にリポジトリ管理者へ非公開でご連絡ください。
