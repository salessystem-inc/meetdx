@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

set "REPO_SLUG=salessystem-inc/meetdx"
set "REPO_URL=https://github.com/%REPO_SLUG%.git"
set "BRANCH=main"

echo ====================================================================
echo  MeetDX - Pull from GitHub
echo  Source: %REPO_URL%
echo ====================================================================

where git >nul 2>&1 || (
    echo [ERROR] git が見つかりません。導入: winget install Git.Git
    pause
    exit /b 1
)

if not exist ".git" (
    echo [INFO] .git が無いため %REPO_URL% から同期を初期化します...
    git init || goto :fail
    git remote add origin "%REPO_URL%" || goto :fail
    git fetch origin || goto :fail
    git checkout -f -B %BRANCH% origin/%BRANCH% || goto :fail
) else (
    for /f "delims=" %%u in ('git remote get-url origin 2^>nul') do set "CUR_URL=%%u"
    if not defined CUR_URL (
        git remote add origin "%REPO_URL%" || goto :fail
    ) else if /i not "!CUR_URL!"=="%REPO_URL%" (
        git remote set-url origin "%REPO_URL%" || goto :fail
    )

    set "HAS_CHANGES="
    for /f "delims=" %%i in ('git status --porcelain') do set "HAS_CHANGES=1"

    git fetch --all --tags || goto :fail
    if defined HAS_CHANGES (
        echo [WARN] 未コミットの変更があります:
        git status -s
        echo.
        set /p CONT="git pull --rebase --autostash origin %BRANCH% を実行しますか? [Y/N]: "
        if /i not "!CONT!"=="Y" goto :fail
        git pull --rebase --autostash origin %BRANCH% || goto :fail
    ) else (
        git pull --rebase origin %BRANCH% || goto :fail
    )
)

echo.
where gh >nul 2>&1
if errorlevel 1 (
    echo [INFO] GitHub CLI (gh) が未導入のためソース同期のみで完了します。
    echo        ビルド済みEXE/ZIPも一括取得する場合: winget install GitHub.cli
    goto :done
)

set /p DL="GitHub Releases (%REPO_SLUG%) からビルド済み成果物を取得しますか? [Y/N]: "
if /i not "%DL%"=="Y" goto :done

set /p TAG="取得するタグ名（空欄なら最新の公開リリース）: "
if not exist "dist_releases" mkdir dist_releases

if "%TAG%"=="" (
    gh release download --repo "%REPO_SLUG%" --dir dist_releases --clobber || goto :fail
) else (
    gh release download "%TAG%" --repo "%REPO_SLUG%" --dir dist_releases --clobber || goto :fail
)
echo [OK] dist_releases フォルダへ成果物をダウンロードしました。

:done
echo.
echo ====================================================================
echo  [SUCCESS] 同期完了しました。
echo ====================================================================
pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] 同期に失敗しました。ログを確認してください。
echo ====================================================================
pause
exit /b 1
