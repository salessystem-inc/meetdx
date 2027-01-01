MeetDX v0.10.17 クイックマニュアル
====================================================================

オンライン会議を、もっと軽く、もっと自由に。
Web ブラウザ（URL 参加）とデスクトップアプリ（Windows / macOS / Linux）の
両方に対応したセルフホスト型 OSS オンライン会議システムです。

配布ページ (GitHub Releases):
  https://github.com/salessystem-inc/meetdx/releases
  ※ v0.x 系は Pre-release として公開されます。全配布物の SHA-256 は
     SHA256SUMS.txt で検証できます。

1. Web 版の導入（FTP アップロードのみ）
   - MeetDX-Web-FTP-v0.10.17.zip を解凍し、meetdx-web 内の全ファイル
     （.htaccess / data/.htaccess / assets/*.wasm / api/*.php 等）を
     HTTPS 対応サーバー（PHP 8.2 以上・PDO SQLite 対応）へアップロードします。
   - https://あなたのドメイン/api/preflight.php を開き、"ready": true を確認します。
   - https://あなたのドメイン/ からルームを作成して会議を開始できます。
   - 既定では SQLite DB は DOCUMENT_ROOT 外の meetdx-data/<instance_id>/ へ
     自動隔離されます。

2. Windows デスクトップ版の利用
   - インストーラ版（MeetDX_0.10.17_x64-setup.exe / MeetDX_0.10.17_x64_en-US.msi）を
     インストールするか、ポータブル版（MeetDX-Windows-Portable-v0.10.17.zip）を
     解凍して meetdx.exe を起動してください。
   - API URL に https://あなたのドメイン/api を入力すると Web 版と相互通話できます。
   - 未署名ビルドのため、初回起動時に SmartScreen の警告が出た場合は
     「詳細情報」→「実行」で起動してください。

3. 自動リリース・ローカルビルドスクリプト（Windows 開発者・管理者向け）
   - push_to_github.bat       : ダブルクリックだけで安全検証＋main プッシュ（CI 10/10 成功後に自動タグ＆公開）
                                （--push-only で main のみ / --wait で完了まで待機）
   - pull_from_github.bat     : 最新ソース取得および GitHub Releases 配布物ダウンロード
   - test_all.bat             : Rust / WASM / TypeScript / PHP の全テスト実行
   - build_local.bat          : Web FTP ZIP または Windows 配布物の対話式ビルド
   - BUILD_MEETDX_RELEASE.bat : Web FTP ZIP + NSIS/MSI + ポータブル ZIP + SHA256SUMS 一括生成

4. 詳細ドキュメント
   - 製品トップ   : README.md / README.en.md
   - 仕様書・設計 : docs/README.md / docs/en/README.md
   - 開発参加方法 : CONTRIBUTING.md / CONTRIBUTING.en.md
   - 変更履歴     : CHANGELOG.md / CHANGELOG.en.md
   - ライセンス   : LICENSE (MIT License)
