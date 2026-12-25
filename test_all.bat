@echo off
setlocal

set "NO_PAUSE=0"
if "%~1"=="--no-pause" set "NO_PAUSE=1"

echo ====================================================================
echo  MeetDX - All Tests (Rust / WASM / TypeScript / PHP)
echo ====================================================================

echo.
echo [1/4] Rust Workspace Tests (meetdx-core and src-tauri)...
cargo test -p meetdx-core --all-features
if errorlevel 1 goto :fail
cargo test --manifest-path src-tauri\Cargo.toml --lib
if errorlevel 1 goto :fail

echo.
echo [2/4] WASM Core Build Check...
where wasm-pack >nul 2>&1
if errorlevel 1 goto :skip_wasm
call npm run build:wasm
if errorlevel 1 goto :fail
goto :step_ts

:skip_wasm
echo [SKIP] wasm-pack not installed; skipping local WASM build (Vitest uses fallback).

:step_ts
echo.
echo [3/4] TypeScript Typecheck and Vitest...
if exist "node_modules" goto :run_ts_checks
echo [INFO] node_modules not found. Verifying lockfile and running npm ci...
node scripts\verify-release-metadata.mjs --safety-only --check-lockfile || exit /b 1
call npm ci
if errorlevel 1 goto :fail

:run_ts_checks
call npm run typecheck
if errorlevel 1 goto :fail
call npm test
if errorlevel 1 goto :fail

echo.
echo [4/4] PHP 8.2+ Syntax Check and SQLite Integration Tests...
where php >nul 2>&1
if errorlevel 1 goto :skip_php
for /r "server-php" %%f in (*.php) do (
    php -l "%%f" >nul
    if errorlevel 1 goto :php_syntax_fail
)
php server-php\tests\run_tests.php
if errorlevel 1 goto :fail
echo [OK] PHP checks passed.
goto :pass

:php_syntax_fail
echo [ERROR] PHP syntax error detected in server-php.
goto :fail

:skip_php
echo [SKIP] php not found locally; PHP tests will run in GitHub Actions.

:pass
echo.
echo ====================================================================
echo  [PASS] All local tests passed.
echo ====================================================================
if "%NO_PAUSE%"=="0" pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] Tests failed. Check the log above.
echo ====================================================================
if "%NO_PAUSE%"=="0" pause
exit /b 1
