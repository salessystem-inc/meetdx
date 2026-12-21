@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

echo ====================================================================
echo  MeetDX - Local Build Tool
echo ====================================================================

where cargo >nul 2>&1 || (
    echo [ERROR] Rust (cargo) が見つかりません。導入コマンド: winget install Rustlang.Rustup
    pause
    exit /b 1
)
where node >nul 2>&1 || (
    echo [ERROR] Node.js が見つかりません。導入コマンド: winget install OpenJS.NodeJS.LTS
    pause
    exit /b 1
)
where wasm-pack >nul 2>&1 || (
    echo [INFO] wasm-pack が未導入のため自動インストールします...
    cargo install wasm-pack --locked
    if errorlevel 1 (
        echo [ERROR] wasm-pack のインストールに失敗しました。
        pause
        exit /b 1
    )
)

if not exist "node_modules" (
    echo [INFO] npm install を実行しています...
    call npm install || goto :fail
)

for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set VER=%%v
if not exist "dist_local" mkdir dist_local

echo.
echo ビルド対象を選択してください (現在バージョン: v%VER%):
echo   [1] Web版 FTP配布用 ZIP のみ（高速）
echo   [2] Windows デスクトップ版（インストーラ + ポータブルZIP）
echo   [3] 両方ビルド
set /p CHOICE="番号を入力 [1/2/3]: "

if "%CHOICE%"=="1" goto :build_web
if "%CHOICE%"=="2" goto :build_win
if "%CHOICE%"=="3" goto :build_both
echo 無効な入力です。
pause
exit /b 1

:build_both
call :do_build_web || goto :fail
call :do_build_win || goto :fail
goto :success

:build_web
call :do_build_web || goto :fail
goto :success

:build_win
call :do_build_win || goto :fail
goto :success

:do_build_web
echo.
echo --- Web版 (WASM + 静的UI + PHP API) をビルド中 ---
call npm run build:wasm:release || exit /b 1
call npm run build || exit /b 1

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$stage = 'dist_local\web_staging\meetdx-web';" ^
  "if (Test-Path 'dist_local\web_staging') { Remove-Item -Recurse -Force 'dist_local\web_staging' };" ^
  "New-Item -ItemType Directory -Force -Path "$stage\data" | Out-Null;" ^
  "Copy-Item -Recurse -Force 'dist\*' $stage;" ^
  "Copy-Item -Recurse -Force 'server-php\api' "$stage\api";" ^
  "Copy-Item -Force 'server-php\config.example.php' $stage;" ^
  "Copy-Item -Force 'server-php\.htaccess' $stage;" ^
  "Copy-Item -Force 'server-php\data\.htaccess' "$stage\data\.htaccess";" ^
  "$zip = "dist_local\MeetDX-Web-FTP-v%VER%.zip";" ^
  "Compress-Archive -Path 'dist_local\web_staging\meetdx-web' -DestinationPath $zip -Force;" ^
  "Write-Host "[OK] 生成完了: $zip""
exit /b %errorlevel%

:do_build_win
echo.
echo --- Windows デスクトップ版 (Tauri v2) をビルド中 ---
call npm run build:wasm:release || exit /b 1
call npm run build || exit /b 1
call npx tauri build || exit /b 1

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$stage = 'dist_local\portable_staging\MeetDX-Portable';" ^
  "if (Test-Path 'dist_local\portable_staging') { Remove-Item -Recurse -Force 'dist_local\portable_staging' };" ^
  "New-Item -ItemType Directory -Force -Path $stage | Out-Null;" ^
  "Copy-Item -Force 'src-tauri\target\release\meetdx.exe' "$stage\meetdx.exe";" ^
  "if (Test-Path 'README.txt') { Copy-Item -Force 'README.txt' "$stage\README.txt" };" ^
  "if (Test-Path 'LICENSE')    { Copy-Item -Force 'LICENSE' "$stage\LICENSE" };" ^
  "Set-Content -Path "$stage\portable.flag" -Value 'portable=true' -Encoding UTF8;" ^
  "$zip = "dist_local\MeetDX-Windows-Portable-v%VER%.zip";" ^
  "Compress-Archive -Path "$stage\*" -DestinationPath $zip -Force;" ^
  "Write-Host "[OK] ポータブル版生成完了: $zip";" ^
  "Write-Host '[INFO] インストーラ出力先: src-tauri\target\release\bundle\'"
exit /b %errorlevel%

:success
echo.
echo ====================================================================
echo  ビルド完了。dist_local フォルダを確認してください。
echo ====================================================================
pause
exit /b 0

:fail
echo.
echo [ERROR] ビルド中にエラーが発生しました。
pause
exit /b 1
