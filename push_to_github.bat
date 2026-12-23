@echo off
setlocal EnableExtensions

rem 1. Move to the directory containing this BAT file
cd /d "%~dp0"

set "REPO_SLUG=salessystem-inc/meetdx"
set "REPO_URL=https://github.com/%REPO_SLUG%.git"
set "BRANCH=main"
set "PUSH_TAG=1"
set "WAIT_ACTIONS=0"
set "NO_PAUSE=0"
set "TMP_VER=%TEMP%\meetdx_ver_%RANDOM%.tmp"
set "TMP_REL=%TEMP%\meetdx_rel_%RANDOM%.tmp"

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--release" goto :arg_release
if /i "%~1"=="--push-only" goto :arg_push_only
if /i "%~1"=="--wait" goto :arg_wait
if /i "%~1"=="--no-pause" goto :arg_no_pause
echo [ERROR] Unknown option: %~1
echo Usage: push_to_github.bat [--release or --push-only] [--wait] [--no-pause]
goto :fail

:arg_release
set "PUSH_TAG=1"
shift
goto :parse_args

:arg_push_only
set "PUSH_TAG=0"
shift
goto :parse_args

:arg_wait
set "WAIT_ACTIONS=1"
shift
goto :parse_args

:arg_no_pause
set "NO_PAUSE=1"
shift
goto :parse_args

:args_done
echo ====================================================================
echo  MeetDX - One-Click GitHub Push [main + Release Tag]
echo  Repository : https://github.com/%REPO_SLUG%
echo  Branch     : %BRANCH%
echo ====================================================================

rem 2. Verify required tools: git and node [gh is optional and auto-discovered]
where git >nul 2>&1
if errorlevel 1 goto :err_no_git

where node >nul 2>&1
if errorlevel 1 goto :err_no_node

where gh >nul 2>&1
if not errorlevel 1 goto :check_pkg
if exist "%ProgramFiles%\GitHub CLI\gh.exe" set "PATH=%PATH%;%ProgramFiles%\GitHub CLI"
if exist "%ProgramFiles(x86)%\GitHub CLI\gh.exe" set "PATH=%PATH%;%ProgramFiles(x86)%\GitHub CLI"
if exist "%LOCALAPPDATA%\Programs\GitHub CLI\gh.exe" set "PATH=%PATH%;%LOCALAPPDATA%\Programs\GitHub CLI"
if exist "%USERPROFILE%\scoop\shims\gh.exe" set "PATH=%PATH%;%USERPROFILE%\scoop\shims"
goto :check_pkg

:err_no_git
echo [ERROR] git not found. Install: winget install Git.Git
goto :fail

:err_no_node
echo [ERROR] node not found. Install: winget install OpenJS.NodeJS.LTS
goto :fail

:check_pkg
rem 3. Auto-detect version from package.json
if not exist "package.json" goto :err_no_pkg
node scripts\verify-release-metadata.mjs --print-version > "%TMP_VER%"
if errorlevel 1 goto :err_bad_ver
set "VER="
set /p "VER="<"%TMP_VER%"
del /q "%TMP_VER%" >nul 2>&1
if not defined VER goto :err_bad_ver
set "TAG=v%VER%"

if "%PUSH_TAG%"=="1" goto :set_msg_release
set "COMMIT_MSG=Update MeetDX %TAG%"
echo [INFO] Mode             : Push %BRANCH% only [--push-only]
echo [INFO] Detected version : %TAG%
goto :step_verify_meta

:set_msg_release
set "COMMIT_MSG=Release MeetDX %TAG%"
echo [INFO] Mode             : Push %BRANCH% + Tag %TAG% [Auto Release]
echo [INFO] Detected version : %TAG%
goto :step_verify_meta

:err_no_pkg
echo [ERROR] package.json not found in %CD%
goto :fail

:err_bad_ver
del /q "%TMP_VER%" >nul 2>&1
echo [ERROR] Failed to read version from package.json.
goto :fail

:step_verify_meta
rem 4. Verify 4 manifests, README, CHANGELOG and artifact filenames
echo.
echo [STEP 1/6] Verifying 4 manifests, README, CHANGELOG and artifact names...
node scripts\verify-release-metadata.mjs --tag "%TAG%"
if errorlevel 1 goto :fail

rem 5. Verify Git repository and sync cleanly with origin/main [supports fresh ZIP folder]
echo.
echo [STEP 2/6] Syncing Git repository with origin/%BRANCH%...
if exist ".git" goto :existing_git

echo [INFO] Fresh extracted ZIP folder detected [.git absent].
echo        Attaching cleanly to origin/%BRANCH% history [no force-push]...
git init || goto :fail
git branch -M %BRANCH% || goto :fail
git remote add origin "%REPO_URL%" || goto :fail
git fetch origin %BRANCH% --tags
if errorlevel 1 goto :warn_first_fetch
git rev-parse --verify origin/%BRANCH% >nul 2>&1
if errorlevel 1 goto :after_git_sync
goto :attach_origin_history

:warn_first_fetch
echo [WARN] Could not fetch origin/%BRANCH% [first push to empty repo?].
goto :after_git_sync

:existing_git
set "CUR_URL="
for /f "delims=" %%u in ('git remote get-url origin 2^>nul') do set "CUR_URL=%%u"
if not defined CUR_URL goto :add_origin_remote
if /i "%CUR_URL%"=="%REPO_URL%" goto :check_branch
echo [INFO] Updating origin URL: %CUR_URL% to %REPO_URL%
git remote set-url origin "%REPO_URL%" || goto :fail
goto :check_branch

:add_origin_remote
git remote add origin "%REPO_URL%" || goto :fail

:check_branch
set "CUR_BRANCH="
for /f "delims=" %%b in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "CUR_BRANCH=%%b"
if /i "%CUR_BRANCH%"=="%BRANCH%" goto :fetch_existing
if /i "%CUR_BRANCH%"=="HEAD" goto :check_unborn_branch
echo [ERROR] Current branch is "%CUR_BRANCH%", expected "%BRANCH%".
echo         Switch to %BRANCH% before running this script.
goto :fail

:check_unborn_branch
git rev-parse --verify HEAD >nul 2>&1
if not errorlevel 1 goto :err_detached_head
git branch -M %BRANCH% || goto :fail
goto :fetch_existing

:err_detached_head
echo [ERROR] Detached HEAD detected. Checkout %BRANCH% before running this script.
goto :fail

:fetch_existing
git fetch origin %BRANCH% --tags || goto :fail
git rev-parse --verify origin/%BRANCH% >nul 2>&1
if errorlevel 1 goto :after_git_sync
git rev-parse --verify HEAD >nul 2>&1
if errorlevel 1 goto :attach_origin_history

git merge-base HEAD origin/%BRANCH% >nul 2>&1
if errorlevel 1 goto :unrelated_attach

set "BEHIND_COUNT=0"
for /f "delims=" %%c in ('git rev-list --count HEAD..origin/%BRANCH% 2^>nul') do set "BEHIND_COUNT=%%c"
if "%BEHIND_COUNT%"=="0" goto :after_git_sync
echo [ERROR] Local branch %BRANCH% is behind origin/%BRANCH% by %BEHIND_COUNT% commit[s].
echo         Run pull_from_github.bat or "git pull --rebase origin %BRANCH%" first.
goto :fail

:unrelated_attach
echo [INFO] Local repo has unrelated history vs origin/%BRANCH%.
echo        Re-basing snapshot cleanly onto origin/%BRANCH% [no force-push]...

:attach_origin_history
git symbolic-ref HEAD refs/heads/%BRANCH% || goto :fail
git update-ref refs/heads/%BRANCH% refs/remotes/origin/%BRANCH% || goto :fail
git reset --mixed HEAD >nul 2>&1 || goto :fail

:after_git_sync
rem 6. Secret and runtime artifact scan + published release overwrite guard
echo.
echo [STEP 3/6] Checking for secrets, local configs, SQLite DBs and recordings...
node scripts\verify-release-metadata.mjs --check-secrets
if errorlevel 1 goto :fail

set "EXISTING_RELEASE_STATE=none"
if not "%PUSH_TAG%"=="1" goto :step_commit
node scripts\verify-ci-for-commit.mjs --mode check-release --repo "%REPO_SLUG%" --tag "%TAG%" > "%TMP_REL%"
if errorlevel 1 goto :warn_rel_check
set /p "EXISTING_RELEASE_STATE="<"%TMP_REL%"
del /q "%TMP_REL%" >nul 2>&1
if /i "%EXISTING_RELEASE_STATE%"=="published" goto :err_already_published
goto :step_commit

:warn_rel_check
del /q "%TMP_REL%" >nul 2>&1
echo [WARN] Could not query GitHub Releases state locally; release.yml will verify on GitHub.
goto :step_commit

:err_already_published
echo [ERROR] GitHub Release %TAG% is ALREADY PUBLISHED.
echo         Refusing to overwrite a published release. Bump version first.
goto :fail

:step_commit
rem 7. Stage, verify staged diff for secrets, and commit
echo.
echo [STEP 4/6] Staging and committing changes [%COMMIT_MSG%]...
git -c core.quotepath=false status -s
set "HAS_CHANGES="
for /f "delims=" %%i in ('git status --porcelain') do set "HAS_CHANGES=1"
if not defined HAS_CHANGES goto :no_new_changes

git add -A || goto :fail
node scripts\verify-release-metadata.mjs --check-staged
if errorlevel 1 goto :staged_secret_fail
git commit -m "%COMMIT_MSG%" || goto :fail
goto :step_push_main

:staged_secret_fail
git reset >nul 2>&1
goto :fail

:no_new_changes
echo [INFO] Working tree matches HEAD. Skipping new commit.

:step_push_main
rem 8. Push main branch [NEVER force-push]
echo.
echo [STEP 5/6] Pushing %BRANCH% to origin...
git push -u origin %BRANCH% || goto :fail

set "HEAD_SHA="
for /f "delims=" %%h in ('git rev-parse HEAD') do set "HEAD_SHA=%%h"
echo [OK] Pushed %BRANCH% at commit %HEAD_SHA%

if "%PUSH_TAG%"=="0" goto :done_push_only

rem 9. Create and push annotated tag %TAG% immediately [NEVER delete or move an existing tag]
echo.
echo [STEP 6/6] Pushing annotated release tag %TAG%...
set "LOCAL_TAG_SHA="
for /f "delims=" %%t in ('git rev-list -n 1 "%TAG%" 2^>nul') do set "LOCAL_TAG_SHA=%%t"

set "REMOTE_TAG_SHA="
for /f "tokens=1" %%t in ('git ls-remote --tags origin "refs/tags/%TAG%^{}" 2^>nul') do set "REMOTE_TAG_SHA=%%t"
if not defined REMOTE_TAG_SHA for /f "tokens=1" %%t in ('git ls-remote --tags origin "refs/tags/%TAG%" 2^>nul') do set "REMOTE_TAG_SHA=%%t"

if defined REMOTE_TAG_SHA goto :handle_existing_remote_tag
if defined LOCAL_TAG_SHA goto :handle_existing_local_tag

git tag -a "%TAG%" -m "Release MeetDX %TAG%" || goto :fail
goto :do_push_tag

:handle_existing_remote_tag
if /i "%REMOTE_TAG_SHA%"=="%HEAD_SHA%" goto :trigger_existing_tag
echo [ERROR] Remote tag %TAG% already exists on a different commit [%REMOTE_TAG_SHA%].
echo         Refusing to delete or move an existing tag. Bump version instead.
goto :fail

:trigger_existing_tag
echo [INFO] Remote tag %TAG% already points to %HEAD_SHA%.
echo [INFO] Dispatching release.yml for existing tag %TAG%...
node scripts\verify-ci-for-commit.mjs --mode dispatch-release --repo "%REPO_SLUG%" --tag "%TAG%" --workflow "release.yml"
if errorlevel 1 goto :fail
goto :after_tag_pushed

:handle_existing_local_tag
if /i "%LOCAL_TAG_SHA%"=="%HEAD_SHA%" goto :do_push_tag
echo [ERROR] Local tag %TAG% already exists on a different commit [%LOCAL_TAG_SHA%].
echo         Refusing to delete or recreate tag %TAG%.
goto :fail

:do_push_tag
git push origin "%TAG%" || goto :fail
echo [OK] Pushed annotated tag %TAG% at commit %HEAD_SHA%

:after_tag_pushed
if "%WAIT_ACTIONS%"=="1" goto :wait_on_actions
echo.
echo ====================================================================
echo  [SUCCESS] Pushed BOTH %BRANCH% and %TAG%!
echo  Commit       : %HEAD_SHA%
echo  CI Actions   : https://github.com/%REPO_SLUG%/actions/workflows/ci.yml
echo  Release Job  : https://github.com/%REPO_SLUG%/actions/workflows/release.yml
echo  Release Page : https://github.com/%REPO_SLUG%/releases/tag/%TAG%
echo --------------------------------------------------------------------
echo  GitHub Actions release.yml automatically waits for ALL 10 ci.yml
echo  jobs to succeed, builds Win/macOS/Linux/Web + SHA256SUMS.txt, and
echo  publishes %TAG% to GitHub Releases. You may close this window.
echo ====================================================================
goto :finish_ok

:wait_on_actions
echo.
echo [WAIT] Waiting for CI [ci.yml] and Release [release.yml] to complete...
node scripts\verify-ci-for-commit.mjs --mode wait-ci --repo "%REPO_SLUG%" --sha "%HEAD_SHA%" --workflow "ci.yml" --min-jobs 10
if errorlevel 1 goto :fail
node scripts\verify-ci-for-commit.mjs --mode wait-release --repo "%REPO_SLUG%" --tag "%TAG%" --sha "%HEAD_SHA%" --workflow "release.yml"
if errorlevel 1 goto :fail
echo.
echo ====================================================================
echo  [SUCCESS] MeetDX %TAG% CI and Release completed!
echo  Release Page : https://github.com/%REPO_SLUG%/releases/tag/%TAG%
echo ====================================================================
goto :finish_ok

:done_push_only
echo.
echo ====================================================================
echo  [SUCCESS] Pushed %BRANCH% only [--push-only]
echo  Commit     : %HEAD_SHA%
echo  CI Actions : https://github.com/%REPO_SLUG%/actions/workflows/ci.yml
echo ====================================================================

:finish_ok
del /q "%TMP_VER%" "%TMP_REL%" >nul 2>&1
if "%NO_PAUSE%"=="0" pause
exit /b 0

:fail
del /q "%TMP_VER%" "%TMP_REL%" >nul 2>&1
echo.
echo ====================================================================
echo  [FAIL] Operation aborted. Check the log above.
echo ====================================================================
if "%NO_PAUSE%"=="0" pause
exit /b 1
