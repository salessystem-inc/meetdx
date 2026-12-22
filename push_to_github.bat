@echo off
setlocal

set "REPO_URL=https://github.com/salessystem-inc/meetdx.git"
set "BRANCH=main"

echo ====================================================================
echo  MeetDX - Push to GitHub
echo  Target: %REPO_URL%
echo ====================================================================

where git >nul 2>&1
if errorlevel 1 (
    echo [ERROR] git not found. Install with: winget install Git.Git
    goto :fail
)

if exist ".git" goto :check_remote
echo [INFO] .git not found. Initializing new repository...
git init || goto :fail
git branch -M %BRANCH% || goto :fail
git remote add origin "%REPO_URL%" || goto :fail
goto :after_remote

:check_remote
set "CUR_URL="
for /f "delims=" %%u in ('git remote get-url origin 2^>nul') do set "CUR_URL=%%u"
if not defined CUR_URL goto :add_remote
if /i "%CUR_URL%"=="%REPO_URL%" goto :after_remote
echo [INFO] Updating origin URL: %CUR_URL% to %REPO_URL%
git remote set-url origin "%REPO_URL%" || goto :fail
goto :after_remote

:add_remote
git remote add origin "%REPO_URL%" || goto :fail

:after_remote
if not exist "%~dp0test_all.bat" goto :check_secrets
set "RUNTEST="
set /p "RUNTEST=Run test_all.bat before push? [Y/N] (default Y): "
if "%RUNTEST%"=="" set "RUNTEST=Y"
if /i not "%RUNTEST%"=="Y" goto :check_secrets
call "%~dp0test_all.bat" --no-pause
if errorlevel 1 goto :test_failed
goto :check_secrets

:test_failed
echo [ERROR] Tests failed. Push aborted.
goto :fail

:check_secrets
if not exist "server-php\config.php" goto :status_check
git check-ignore -q "server-php/config.php"
if errorlevel 1 (
    echo [WARN] server-php\config.php is not ignored by .gitignore.
    echo        Aborting to avoid leaking secrets.
    goto :fail
)

:status_check
echo.
echo [Changed files]
git status -s
echo.

set "HAS_HEAD=1"
git rev-parse --verify HEAD >nul 2>&1
if errorlevel 1 set "HAS_HEAD=0"

set "HAS_CHANGES="
for /f "delims=" %%i in ('git status --porcelain') do set "HAS_CHANGES=1"

set "MSG="
if not defined HAS_CHANGES goto :no_changes
if "%HAS_HEAD%"=="0" goto :prompt_initial_commit
set /p "MSG=Commit message (blank to skip commit): "
if "%MSG%"=="" goto :do_push
goto :do_commit

:prompt_initial_commit
set /p "MSG=Initial commit message (blank for MeetDX v0.2.29): "
if "%MSG%"=="" set "MSG=Initial commit: MeetDX v0.2.29"

:do_commit
git add -A || goto :fail
git commit -m "%MSG%" || goto :fail
goto :do_push

:no_changes
echo [INFO] No uncommitted changes. Proceeding to push...

:do_push
echo.
echo [Push] Sending to %REPO_URL% (%BRANCH%)...
git push -u origin %BRANCH%
if not errorlevel 1 goto :tag_prompt

echo.
echo [WARN] Standard push was rejected. Fetching origin/%BRANCH%...
git fetch origin %BRANCH% || goto :fail

git rev-parse --verify HEAD >nul 2>&1
if errorlevel 1 (
    echo [ERROR] No local commit exists yet.
    goto :fail
)

echo.
echo [Remote latest commit on origin/%BRANCH%]
git log -1 --oneline origin/%BRANCH%
echo.

git merge-base HEAD origin/%BRANCH% >nul 2>&1
if errorlevel 1 goto :unrelated_history

echo [INFO] Local and remote share commit history.
set "DO_REBASE="
set /p "DO_REBASE=Run git pull --rebase origin %BRANCH% and push again? [Y/N]: "
if /i not "%DO_REBASE%"=="Y" goto :fail
git pull --rebase origin %BRANCH% || goto :fail
git push -u origin %BRANCH% || goto :fail
goto :tag_prompt

:unrelated_history
echo [INFO] Local repo has an unrelated history (fresh ZIP folder vs existing GitHub repo).
echo   [S] Commit local snapshot on top of origin/%BRANCH% (no conflicts, no force-push)
echo   [R] Run git pull --rebase --allow-unrelated-histories (may have conflicts)
echo   [N] Cancel
set "SYNC_MODE="
set /p "SYNC_MODE=Select [S/R/N] (default S): "
if "%SYNC_MODE%"=="" set "SYNC_MODE=S"
if /i "%SYNC_MODE%"=="S" goto :soft_sync
if /i "%SYNC_MODE%"=="R" goto :rebase_unrelated
goto :fail

:soft_sync
set "SYNC_MSG=%MSG%"
if not defined SYNC_MSG set /p "SYNC_MSG=Commit message on top of origin/%BRANCH% (blank for Update MeetDX v0.2.29): "
if "%SYNC_MSG%"=="" set "SYNC_MSG=Update MeetDX v0.2.29"
git reset --soft origin/%BRANCH% || goto :fail
git diff --cached --quiet
if not errorlevel 1 goto :already_synced
git commit -m "%SYNC_MSG%" || goto :fail
git push -u origin %BRANCH% || goto :fail
goto :tag_prompt

:already_synced
echo [INFO] Local commit tree already matches origin/%BRANCH%. Nothing new to push.
goto :tag_prompt

:rebase_unrelated
git pull --rebase --allow-unrelated-histories origin %BRANCH% || goto :fail
git push -u origin %BRANCH% || goto :fail

:tag_prompt
echo.
set "RELTAG="
set /p "RELTAG=Create and push release tag? e.g. v0.2.29 (blank to skip): "
if "%RELTAG%"=="" goto :done

if /i not "%RELTAG:~0,1%"=="v" (
    echo [ERROR] Tag must start with v (e.g. v0.2.29).
    goto :fail
)

set "TAGVER=%RELTAG:~1%"
where node >nul 2>&1
if errorlevel 1 goto :do_tag

if not exist "package.json" goto :check_tauri_ver
set "PKGVER="
for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set "PKGVER=%%v"
if not "%TAGVER%"=="%PKGVER%" goto :ver_mismatch_pkg

:check_tauri_ver
if not exist "src-tauri\tauri.conf.json" goto :do_tag
set "TAURIVER="
for /f "delims=" %%v in ('node -p "require('./src-tauri/tauri.conf.json').version"') do set "TAURIVER=%%v"
if not "%TAGVER%"=="%TAURIVER%" goto :ver_mismatch_tauri
goto :do_tag

:ver_mismatch_pkg
echo [ERROR] Tag (%TAGVER%) does not match package.json (%PKGVER%).
goto :fail

:ver_mismatch_tauri
echo [ERROR] Tag (%TAGVER%) does not match src-tauri\tauri.conf.json (%TAURIVER%).
goto :fail

:do_tag
git tag -a "%RELTAG%" -m "Release %RELTAG%" || goto :fail
git push origin "%RELTAG%" || goto :fail
echo [OK] Pushed tag %RELTAG%.
echo      Actions: https://github.com/salessystem-inc/meetdx/actions

:done
echo.
echo ====================================================================
echo  [SUCCESS] Completed: https://github.com/salessystem-inc/meetdx
echo ====================================================================
pause
exit /b 0

:fail
echo.
echo ====================================================================
echo  [FAIL] Stopped. Check the log above.
echo ====================================================================
pause
exit /b 1
