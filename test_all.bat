@echo off
chcp 65001 >nul
setlocal

set NO_PAUSE=0
if "%~1"=="--no-pause" set NO_PAUSE=1

echo ====================================================================
echo  MeetDX - All Tests (Rust / WASM / TypeScript / PHP)
echo ====================================================================

echo.
echo [1/4] Rust Workspace Tests (meetdx-core ^& src-tauri)...
cargo test -p meetdx-core --all-features
if errorlevel 1 goto :fail
cargo test --manifest-path src-tauri\Cargo.toml --lib
if errorlevel 1 goto :fail

echo.
echo [2/4] WASM Core Build Check...
where wasm-pack >nul 2>&1
if errorlevel 1 (
    echo [SKIP] wasm-pack 未導入のため WASM ビルドをスキップします（Vitestはフォールバックで実行）。
) else (
    call npm run build:wasm
    if errorlevel 1 goto :fail
)

echo.
echo [3/4] TypeScript Typecheck ^& Vitest...
if not exist "node_modules" (
    echo [INFO] node_modules が無いため npm install を実行します...
    call npm install
    if errorlevel 1 goto :fail
)
call npm run typecheck
if errorlevel 1 goto :fail
call npm test
if errorlevel 1 goto :fail

echo.
echo [4/4] PHP 8.2+ Syntax Check ^& SQLite Integration Tests...
where php >nul 2>&1
if errorlevel 1 (
    echo [SKIP] ローカルに php が見つからないためスキップします（GitHub Actions で検証されます）。
) else (
    for /r "server-php" %%f in (*.php) do (
        php -l "%%f" >nul
        if errorlevel 1 (
            echo [ERROR] PHP 構文エラー: %%f
            goto :fail
        )
    )
    php server-php\tests\run_tests.php
    if errorlevel 1 goto :fail
    echo [OK] PHP チェック完了
)

echo.
echo ====================================================================
echo  [PASS] すべてのローカルテストに合格しました。
echo ====================================================================
if "%NO_PAUSE%"=="0" pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] テストに失敗しました。ログを確認してください。
echo ====================================================================
if "%NO_PAUSE%"=="0" pause
exit /b 1
