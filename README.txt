MeetDX v0.2.32 クイックガイド
====================================================================

1. GitHub (salessystem-inc/meetdx) へのプッシュ
   - 事前に GitHub の Settings -> Actions -> General -> Workflow permissions で
     "Read and write permissions" を有効にしてください。
   - push_to_github.bat を実行すると、テスト実行・コミット・プッシュ、
     さらに任意で v0.2.32 タグ発行（全OS自動ビルド開始）まで行えます。

2. 最新ソースとリリース成果物の取得
   - pull_from_github.bat を実行すると git pull と GitHub Releases の
     ビルド済み EXE / Web FTP ZIP を dist_releases\ へ一括取得できます。

3. 手元での一括ビルド (Windows EXE + ポータブルZIP + Web FTP ZIP)
   - BUILD_MEETDX_RELEASE.bat を実行してください。
   - release_out\MeetDX_v0.2.32\ に全配布物が生成されます。

4. Web版の導入 (FTPアップロードのみ)
   - MeetDX-Web-FTP-v0.2.32.zip を解凍し、HTTPS対応のレンタルサーバーへ
     FTPアップロードしてください。
   - https://あなたのドメイン/api/preflight.php にアクセスして
     "ready": true を確認後、index.html からそのままオンライン会議を始められます。
   - デスクトップ版からは API URL に https://あなたのドメイン/api を入力して接続します。
