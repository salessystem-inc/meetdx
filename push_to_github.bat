@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

set "REPO_URL=https://github.com/salessystem-inc/meetdx.git"
set "BRANCH=main"

echo ====================================================================
echo  MeetDX - Push to GitHub
echo  Target: %REPO_URL%
echo ====================================================================

where git >nul 2>&1 || (
    echo [ERROR] git が見つかりません。導入: winget install Git.Git
    pause
    exit /b 1
)

if not exist ".git" (
    echo [INFO] .git が存在しないため、新規リポジトリとして初期化します...
    git init || goto :fail
    git branch -M %BRANCH% || goto :fail
    git remote add origin "%REPO_URL%" || goto :fail
) else (
    for /f "delims=" %%u in ('git remote get-url origin 2^>nul') do set "CUR_URL=%%u"
    if not defined CUR_URL (
        git remote add origin "%REPO_URL%" || goto :fail
    ) else if /i not "!CUR_URL!"=="%REPO_URL%" (
        echo [INFO] origin URL を更新します: !CUR_URL! -^> %REPO_URL%
        git remote set-url origin "%REPO_URL%" || goto :fail
    )
)

if exist "%~dp0test_all.bat" (
    set /p RUNTEST="プッシュ前に test_all.bat を実行しますか? [Y/N] (既定: Y): "
    if "!RUNTEST!"=="" set RUNTEST=Y
    if /i "!RUNTEST!"=="Y" (
        call "%~dp0test_all.bat" --no-pause
        if errorlevel 1 (
            echo [ERROR] テストに失敗したためプッシュを中止しました。
            pause
            exit /b 1
        )
    )
)

if exist "server-php\config.php" (
    git check-ignore -q "server-php/config.php"
    if errorlevel 1 (
        echo [WARN] server-php/config.php が .gitignore で除外されていません。
        echo        TURN シークレット等の漏洩防止のため .gitignore を確認してください。
        pause
        exit /b 1
    )
)

echo.
echo [変更ファイル一覧]
git status -s
echo.

set "HAS_HEAD=1"
git rev-parse --verify HEAD >nul 2>&1 || set "HAS_HEAD=0"

set "HAS_CHANGES="
for /f "delims=" %%i in ('git status --porcelain') do set "HAS_CHANGES=1"

if defined HAS_CHANGES (
    if "%HAS_HEAD%"=="0" (
        set /p MSG="初回コミットメッセージ (空欄: Initial commit: MeetDX v0.2.1): "
        if "!MSG!"=="" set "MSG=Initial commit: MeetDX v0.2.1"
    ) else (
        set /p MSG="コミットメッセージ (空欄でコミットせずプッシュのみ): "
    )
    if not "!MSG!"=="" (
        git add -A || goto :fail
        git commit -m "!MSG!" || goto :fail
    )
) else (
    echo [INFO] 新しいファイル変更はありません。プッシュ確認へ進みます。
)

echo.
echo [Push] %REPO_URL% (%BRANCH%) へ送信中...
git push -u origin %BRANCH%
if errorlevel 1 (
    echo [WARN] 通常プッシュに失敗しました（リモート側に README や LICENSE が先にある可能性があります）。
    set /p DO_REBASE="git pull --rebase origin %BRANCH% を実行して再プッシュしますか? [Y/N]: "
    if /i "!DO_REBASE!"=="Y" (
        git pull --rebase origin %BRANCH% || goto :fail
        git push -u origin %BRANCH% || goto :fail
    ) else (
        goto :fail
    )
)

echo.
set /p RELTAG="リリースビルドを発火するタグを発行しますか? 例: v0.2.1 (空欄でスキップ): "
if "%RELTAG%"=="" goto :done

if /i not "%RELTAG:~0,1%"=="v" (
    echo [ERROR] タグ名は v から始めてください（例: v0.2.1）。
    goto :fail
)

set "TAGVER=%RELTAG:~1%"
where node >nul 2>&1 && (
    if exist "package.json" (
        for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set "PKGVER=%%v"
        if not "!TAGVER!"=="!PKGVER!" (
            echo [ERROR] タグ (!TAGVER!) と package.json (!PKGVER!) のバージョンが一致しません。
            goto :fail
        )
    )
    if exist "src-tauri\tauri.conf.json" (
        for /f "delims=" %%v in ('node -p "require('./src-tauri/tauri.conf.json').version"') do set "TAURIVER=%%v"
        if not "!TAGVER!"=="!TAURIVER!" (
            echo [ERROR] タグ (!TAGVER!) と src-tauri/tauri.conf.json (!TAURIVER!) のバージョンが一致しません。
            goto :fail
        )
    )
)

git tag -a "%RELTAG%" -m "Release %RELTAG%" || goto :fail
git push origin "%RELTAG%" || goto :fail
echo [OK] タグ %RELTAG% をプッシュしました。
echo      進捗確認: https://github.com/salessystem-inc/meetdx/actions

:done
echo.
echo ====================================================================
echo  [SUCCESS] 完了しました: https://github.com/salessystem-inc/meetdx
echo ====================================================================
pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] 処理が中断されました。上のログを確認してください。
echo ====================================================================
pause
exit /b 1
