@echo off
setlocal

set "REPO_SLUG=salessystem-inc/meetdx"
set "REPO_URL=https://github.com/%REPO_SLUG%.git"
set "BRANCH=main"

echo ====================================================================
echo  MeetDX - Pull from GitHub
echo  Source: %REPO_URL%
echo ====================================================================

where git >nul 2>&1
if errorlevel 1 (
    echo [ERROR] git not found. Install with: winget install Git.Git
    goto :fail
)

if exist ".git" goto :existing_repo
echo [INFO] .git not found. Initializing sync from %REPO_URL%...
git init || goto :fail
git remote add origin "%REPO_URL%" || goto :fail
git fetch origin || goto :fail
git checkout -f -B %BRANCH% origin/%BRANCH% || goto :fail
goto :check_gh

:existing_repo
set "CUR_URL="
for /f "delims=" %%u in ('git remote get-url origin 2^>nul') do set "CUR_URL=%%u"
if not defined CUR_URL goto :add_remote
if /i "%CUR_URL%"=="%REPO_URL%" goto :do_fetch
git remote set-url origin "%REPO_URL%" || goto :fail
goto :do_fetch

:add_remote
git remote add origin "%REPO_URL%" || goto :fail

:do_fetch
set "HAS_CHANGES="
for /f "delims=" %%i in ('git status --porcelain') do set "HAS_CHANGES=1"

git fetch --all --tags || goto :fail
if defined HAS_CHANGES goto :pull_dirty
git pull --rebase origin %BRANCH% || goto :fail
goto :check_gh

:pull_dirty
echo [WARN] Uncommitted local changes detected:
git status -s
echo.
set "CONT="
set /p "CONT=Run git pull --rebase --autostash origin %BRANCH%? [Y/N]: "
if /i not "%CONT%"=="Y" goto :fail
git pull --rebase --autostash origin %BRANCH% || goto :fail

:check_gh
echo.
where gh >nul 2>&1
if errorlevel 1 (
    echo [INFO] GitHub CLI [gh] not found. Source sync complete.
    echo        To also download release assets: winget install GitHub.cli
    goto :done
)

set "DL="
set /p "DL=Download release assets from GitHub Releases (%REPO_SLUG%)? [Y/N]: "
if /i not "%DL%"=="Y" goto :done

set "TAG="
set /p "TAG=Release tag to download (blank for latest release): "
if not exist "dist_releases" mkdir dist_releases

if "%TAG%"=="" goto :dl_latest
gh release download "%TAG%" --repo "%REPO_SLUG%" --dir dist_releases --clobber || goto :fail
goto :dl_ok

:dl_latest
gh release download --repo "%REPO_SLUG%" --dir dist_releases --clobber || goto :fail

:dl_ok
echo [OK] Downloaded release assets to dist_releases folder.

:done
echo.
echo ====================================================================
echo  [SUCCESS] Sync completed.
echo ====================================================================
pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] Sync failed. Check the log above.
echo ====================================================================
pause
exit /b 1
