@echo off
setlocal

echo ====================================================================
echo  MeetDX - All-in-One Release Builder
echo  (Web FTP Package + Windows Installer .exe + Windows Portable ZIP)
echo ====================================================================

where cargo >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Rust not found. Install: winget install Rustlang.Rustup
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
cargo install wasm-pack --locked || goto :fail

:check_npm
if exist "node_modules" goto :check_versions
echo [INFO] Running npm install...
call npm install || goto :fail

:check_versions
set "VER="
set "TVER="
for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set "VER=%%v"
for /f "delims=" %%v in ('node -p "require('./src-tauri/tauri.conf.json').version"') do set "TVER=%%v"
if not "%VER%"=="%TVER%" (
    echo [ERROR] Version mismatch: package.json=%VER% vs tauri.conf.json=%TVER%
    goto :fail
)
echo [INFO] Target release version: v%VER%

echo.
echo [Step 1/4] Running all automated tests (test_all.bat)...
call "%~dp0test_all.bat" --no-pause || goto :fail

echo.
echo [Step 2/4] Building Rust WASM core and Web UI (release)...
call npm run build:wasm:release || goto :fail
call npm run build || goto :fail

echo.
echo [Step 3/4] Building Windows Desktop installers (NSIS .exe / .msi)...
call npx tauri build || goto :fail

echo.
echo [Step 4/4] Assembling release_out\MeetDX_v%VER%...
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
  "$webZip = Join-Path $out ('MeetDX-Web-FTP-v' + $ver + '.zip');" ^
  "Compress-Archive -Path (Join-Path $out '_stage_web\meetdx-web') -DestinationPath $webZip -Force;" ^
  "Remove-Item -Recurse -Force (Join-Path $out '_stage_web');" ^
  "$portStage = Join-Path $out '_stage_portable\MeetDX-Portable';" ^
  "New-Item -ItemType Directory -Force -Path $portStage | Out-Null;" ^
  "Copy-Item -Force 'src-tauri\target\release\meetdx.exe' (Join-Path $portStage 'meetdx.exe');" ^
  "if (Test-Path 'LICENSE') { Copy-Item -Force 'LICENSE' $portStage };" ^
  "if (Test-Path 'README.txt') { Copy-Item -Force 'README.txt' $portStage };" ^
  "Set-Content -Path (Join-Path $portStage 'portable.flag') -Value 'portable=true' -Encoding UTF8;" ^
  "$portZip = Join-Path $out ('MeetDX-Windows-Portable-v' + $ver + '.zip');" ^
  "Compress-Archive -Path (Join-Path $portStage '*') -DestinationPath $portZip -Force;" ^
  "Remove-Item -Recurse -Force (Join-Path $out '_stage_portable');" ^
  "Get-ChildItem -Path 'src-tauri\target\release\bundle\nsis\*.exe' -ErrorAction SilentlyContinue | Copy-Item -Destination $out -Force;" ^
  "Get-ChildItem -Path 'src-tauri\target\release\bundle\msi\*.msi' -ErrorAction SilentlyContinue | Copy-Item -Destination $out -Force;" ^
  "if (Test-Path 'README.txt') { Copy-Item -Force 'README.txt' (Join-Path $out 'README_FIRST.txt') };" ^
  "$hashes = Get-ChildItem -Path $out -File | ForEach-Object { $h = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower(); $h + '  ' + $_.Name };" ^
  "Set-Content -Path (Join-Path $out 'SHA256SUMS.txt') -Value $hashes -Encoding UTF8;" ^
  "Write-Host ('[OK] Release artifacts exported to ' + $out)"
if errorlevel 1 goto :fail

echo.
echo ====================================================================
echo  [SUCCESS] Build completed: %OUT_DIR%
echo ====================================================================
dir /b "%OUT_DIR%"
pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] Build failed. Check the log above.
echo ====================================================================
pause
exit /b 1
