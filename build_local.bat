@echo off
setlocal

echo ====================================================================
echo  MeetDX - Local Build Tool
echo ====================================================================

where cargo >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Rust (cargo) not found. Install: winget install Rustlang.Rustup
    goto :fail
)
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js not found. Install: winget install OpenJS.NodeJS.LTS
    goto :fail
)

where wasm-pack >nul 2>&1
if not errorlevel 1 goto :check_npm
echo [INFO] Installing wasm-pack...
cargo install wasm-pack --locked
if errorlevel 1 (
    echo [ERROR] Failed to install wasm-pack.
    goto :fail
)

:check_npm
if exist "node_modules" goto :read_ver
echo [INFO] Running npm install...
call npm install
if errorlevel 1 goto :fail

:read_ver
set "VER="
for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set "VER=%%v"
if not defined VER (
    echo [ERROR] Failed to read version from package.json.
    goto :fail
)
if not exist "dist_local" mkdir dist_local

echo.
echo Select build target (current version: v%VER%):
echo   [1] Web Edition FTP ZIP only (fast)
echo   [2] Windows Desktop (NSIS/MSI installer + Portable ZIP)
echo   [3] Build both
set "CHOICE="
set /p "CHOICE=Enter choice [1/2/3]: "

if "%CHOICE%"=="1" goto :build_web
if "%CHOICE%"=="2" goto :build_win
if "%CHOICE%"=="3" goto :build_both
echo [ERROR] Invalid choice.
goto :fail

:build_both
call :do_build_web
if errorlevel 1 goto :fail
call :do_build_win
if errorlevel 1 goto :fail
goto :success

:build_web
call :do_build_web
if errorlevel 1 goto :fail
goto :success

:build_win
call :do_build_win
if errorlevel 1 goto :fail
goto :success

:do_build_web
echo.
echo --- Building Web Edition (WASM + Static UI + PHP API) ---
call npm run build:wasm:release || exit /b 1
call npm run build || exit /b 1

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$ver = '%VER%';" ^
  "$stage = 'dist_local\web_staging\meetdx-web';" ^
  "if (Test-Path 'dist_local\web_staging') { Remove-Item -Recurse -Force 'dist_local\web_staging' };" ^
  "New-Item -ItemType Directory -Force -Path (Join-Path $stage 'data') | Out-Null;" ^
  "Copy-Item -Recurse -Force 'dist\*' $stage;" ^
  "Copy-Item -Recurse -Force 'server-php\api' (Join-Path $stage 'api');" ^
  "Copy-Item -Force 'server-php\config.example.php' $stage;" ^
  "Copy-Item -Force 'server-php\.htaccess' $stage;" ^
  "Copy-Item -Force 'server-php\data\.htaccess' (Join-Path $stage 'data\.htaccess');" ^
  "$zip = Join-Path 'dist_local' ('MeetDX-Web-FTP-v' + $ver + '.zip');" ^
  "Compress-Archive -Path 'dist_local\web_staging\meetdx-web' -DestinationPath $zip -Force;" ^
  "Write-Host ('[OK] Created: ' + $zip)"
exit /b %errorlevel%

:do_build_win
echo.
echo --- Building Windows Desktop (Tauri v2) ---
call npm run build:wasm:release || exit /b 1
call npm run build || exit /b 1
call npx tauri build || exit /b 1

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$ver = '%VER%';" ^
  "$stage = 'dist_local\portable_staging\MeetDX-Portable';" ^
  "if (Test-Path 'dist_local\portable_staging') { Remove-Item -Recurse -Force 'dist_local\portable_staging' };" ^
  "New-Item -ItemType Directory -Force -Path $stage | Out-Null;" ^
  "Copy-Item -Force 'src-tauri\target\release\meetdx.exe' (Join-Path $stage 'meetdx.exe');" ^
  "if (Test-Path 'README.txt') { Copy-Item -Force 'README.txt' (Join-Path $stage 'README.txt') };" ^
  "if (Test-Path 'LICENSE') { Copy-Item -Force 'LICENSE' (Join-Path $stage 'LICENSE') };" ^
  "Set-Content -Path (Join-Path $stage 'portable.flag') -Value 'portable=true' -Encoding UTF8;" ^
  "$zip = Join-Path 'dist_local' ('MeetDX-Windows-Portable-v' + $ver + '.zip');" ^
  "Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -Force;" ^
  "Write-Host ('[OK] Portable ZIP created: ' + $zip);" ^
  "Write-Host '[INFO] Installers: src-tauri\target\release\bundle\'"
exit /b %errorlevel%

:success
echo.
echo ====================================================================
echo  [SUCCESS] Build completed. Check dist_local folder.
echo ====================================================================
pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] Build failed. Check the log above.
echo ====================================================================
pause
exit /b 1
