@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

echo ====================================================================
echo  MeetDX - All-in-One Release Builder
echo  (Web FTP Package + Windows Installer .exe + Windows Portable ZIP)
echo ====================================================================

where cargo >nul 2>&1 || (
    echo [ERROR] Rust が未導入です。導入: winget install Rustlang.Rustup
    pause
    exit /b 1
)
where node >nul 2>&1 || (
    echo [ERROR] Node.js が未導入です。導入: winget install OpenJS.NodeJS.LTS
    pause
    exit /b 1
)
where wasm-pack >nul 2>&1 || (
    echo [INFO] wasm-pack をインストールしています...
    cargo install wasm-pack --locked || goto :fail
)

if not exist "node_modules" (
    echo [INFO] npm 依存パッケージをインストールしています...
    call npm install || goto :fail
)

for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set VER=%%v
for /f "delims=" %%v in ('node -p "require('./src-tauri/tauri.conf.json').version"') do set TVER=%%v
if not "%VER%"=="%TVER%" (
    echo [ERROR] バージョン不一致: package.json=%VER% / tauri.conf.json=%TVER%
    pause
    exit /b 1
)
echo [INFO] ビルド対象バージョン: v%VER%

echo.
echo [Step 1/4] 全自動テスト (test_all.bat) を実行中...
call "%~dp0test_all.bat" --no-pause || goto :fail

echo.
echo [Step 2/4] Rust WASM コア ＆ Web UI 本番ビルド中...
call npm run build:wasm:release || goto :fail
call npm run build || goto :fail

echo.
echo [Step 3/4] Windows デスクトップ版 (NSIS .exe / .msi) をビルド中...
call npx tauri build || goto :fail

echo.
echo [Step 4/4] 配布パッケージ (Web FTP ZIP / Installer / Portable ZIP) を集約中...
set "OUT_DIR=release_out\MeetDX_v%VER%"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$ver = '%VER%';" ^
  "$out = '%OUT_DIR%';" ^
  "if (Test-Path $out) { Remove-Item -Recurse -Force $out };" ^
  "New-Item -ItemType Directory -Force -Path $out | Out-Null;" ^
  "$webStage = Join-Path $out '_stage_web\meetdx-web';" ^
  "New-Item -ItemType Directory -Force -Path (Join-Path $webStage 'data') | Out-Null;" ^
  "Copy-Item -Recurse -Force 'dist\*' $webStage;" ^
  "Copy-Item -Recurse -Force 'server-php\api' (Join-Path $webStage 'api');" ^
  "Copy-Item -Force 'server-php\config.example.php' $webStage;" ^
  "Copy-Item -Force 'server-php\.htaccess' $webStage;" ^
  "Copy-Item -Force 'server-php\data\.htaccess' (Join-Path $webStage 'data\.htaccess');" ^
  "$webZip = Join-Path $out "MeetDX-Web-FTP-v$ver.zip";" ^
  "Compress-Archive -Path (Join-Path $out '_stage_web\meetdx-web') -DestinationPath $webZip -Force;" ^
  "Remove-Item -Recurse -Force (Join-Path $out '_stage_web');" ^
  "$portStage = Join-Path $out '_stage_portable\MeetDX-Portable';" ^
  "New-Item -ItemType Directory -Force -Path $portStage | Out-Null;" ^
  "Copy-Item -Force 'src-tauri\target\release\meetdx.exe' (Join-Path $portStage 'meetdx.exe');" ^
  "if (Test-Path 'LICENSE')    { Copy-Item -Force 'LICENSE' $portStage };" ^
  "if (Test-Path 'README.txt') { Copy-Item -Force 'README.txt' $portStage };" ^
  "Set-Content -Path (Join-Path $portStage 'portable.flag') -Value 'portable=true' -Encoding UTF8;" ^
  "$portZip = Join-Path $out "MeetDX-Windows-Portable-v$ver.zip";" ^
  "Compress-Archive -Path (Join-Path $portStage '*') -DestinationPath $portZip -Force;" ^
  "Remove-Item -Recurse -Force (Join-Path $out '_stage_portable');" ^
  "Get-ChildItem -Path 'src-tauri\target\release\bundle\nsis\*.exe' -ErrorAction SilentlyContinue | Copy-Item -Destination $out -Force;" ^
  "Get-ChildItem -Path 'src-tauri\target\release\bundle\msi\*.msi'  -ErrorAction SilentlyContinue | Copy-Item -Destination $out -Force;" ^
  "$hashes = Get-ChildItem -Path $out -File | ForEach-Object { $h = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower(); "$h  $($_.Name)" };" ^
  "Set-Content -Path (Join-Path $out 'SHA256SUMS.txt') -Value $hashes -Encoding UTF8;" ^
  "$readme = @(" ^
  "  "MeetDX v$ver 配布パッケージ"," ^
  "  "===================================="," ^
  "  "1. ブラウザ版 (Google Meet 形式 / 初回FTPアップロードのみ):"," ^
  "  "   - MeetDX-Web-FTP-v$ver.zip を解凍し、レンタルサーバーの HTTPS フォルダへ FTP アップロードしてください。"," ^
  "  "   - 初回確認: https://あなたのドメイン/api/preflight.php を開き ready:true を確認後、index.html から会議開始できます。"," ^
  "  ""," ^
  "  "2. Windows デスクトップ版 (Zoom 形式):"," ^
  "  "   - インストーラ版 (*-setup.exe) を実行してインストール、または MeetDX-Windows-Portable-v$ver.zip を解凍して meetdx.exe を起動してください。"," ^
  "  "   - 接続先 API URL に上記サーバーの https://あなたのドメイン/api を入力すると、ブラウザ参加者とデスクトップ参加者が同じ会議室で通話できます。"" ^
  ");" ^
  "Set-Content -Path (Join-Path $out 'README_FIRST.txt') -Value $readme -Encoding UTF8;" ^
  "Write-Host "[OK] すべての配布物を $out へ出力しました。""
if errorlevel 1 goto :fail

echo.
echo ====================================================================
echo  [SUCCESS] ビルド完了: %OUT_DIR%
echo ====================================================================
dir /b "%OUT_DIR%"
pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] ビルドに失敗しました。エラー出力を確認してください。
echo ====================================================================
pause
exit /b 1
