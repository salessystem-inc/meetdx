@echo off
setlocal EnableExtensions

rem 1. Move to the directory containing this BAT file
cd /d "%~dp0"

set "REPO_SLUG=salessystem-inc/meetdx"
set "REPO_URL=https://github.com/%REPO_SLUG%.git"
set "BRANCH=main"
set "MODE="
set "NON_INTERACTIVE=0"
set "NO_PAUSE=0"
set "TMP_VER=%TEMP%\meetdx_ver_%RANDOM%.tmp"
set "TMP_REL=%TEMP%\meetdx_rel_%RANDOM%.tmp"

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--release" goto :arg_release
if /i "%~1"=="--push-only" goto :arg_push_only
if /i "%~1"=="--no-pause" goto :arg_no_pause
echo [ERROR] Unknown option: %~1
echo Usage: push_to_github.bat [--release or --push-only] [--no-pause]
goto :fail

:arg_release
set "MODE=1"
set "NON_INTERACTIVE=1"
shift
goto :parse_args

:arg_push_only
set "MODE=2"
set "NON_INTERACTIVE=1"
shift
goto :parse_args

:arg_no_pause
set "NO_PAUSE=1"
shift
goto :parse_args

:args_done
echo ====================================================================
echo  MeetDX - Automated GitHub Push, CI Verify and Release Tool
echo  Repository : https://github.com/%REPO_SLUG%
echo  Branch     : %BRANCH%
echo ====================================================================

rem 2. Verify required tools: git and node (gh is optional and auto-discovered if present)
where git >nul 2>&1
if errorlevel 1 goto :err_no_git

where node >nul 2>&1
if errorlevel 1 goto :err_no_node

rem Optional: auto-discover GitHub CLI [gh] from standard Windows locations if not on PATH
where gh >nul 2>&1
if not errorlevel 1 goto :gh_ready
if exist "%ProgramFiles%\GitHub CLI\gh.exe" set "PATH=%PATH%;%ProgramFiles%\GitHub CLI"
where gh >nul 2>&1
if not errorlevel 1 goto :gh_ready
if exist "%ProgramFiles(x86)%\GitHub CLI\gh.exe" set "PATH=%PATH%;%ProgramFiles(x86)%\GitHub CLI"
where gh >nul 2>&1
if not errorlevel 1 goto :gh_ready
if exist "%LOCALAPPDATA%\Programs\GitHub CLI\gh.exe" set "PATH=%PATH%;%LOCALAPPDATA%\Programs\GitHub CLI"
where gh >nul 2>&1
if not errorlevel 1 goto :gh_ready
if exist "%USERPROFILE%\scoop\shims\gh.exe" set "PATH=%PATH%;%USERPROFILE%\scoop\shims"
where gh >nul 2>&1
if not errorlevel 1 goto :gh_ready
echo [INFO] GitHub CLI [gh] not installed; using Git credentials and Node.js GitHub API.
goto :check_pkg

:gh_ready
gh auth status >nul 2>&1
if errorlevel 1 goto :gh_not_logged_in
echo [INFO] GitHub CLI [gh] detected and authenticated.
goto :check_pkg

:gh_not_logged_in
echo [INFO] GitHub CLI [gh] found but not logged in; using Git credentials and Node.js GitHub API.
goto :check_pkg

:err_no_git
echo [ERROR] git not found. Install: winget install Git.Git
goto :fail

:err_no_node
echo [ERROR] node not found. Install: winget install OpenJS.NodeJS.LTS
goto :fail

:check_pkg
rem 3. Auto-detect version from package.json (checked via file to preserve exact exit code)
if not exist "package.json" goto :err_no_pkg
node scripts\verify-release-metadata.mjs --print-version > "%TMP_VER%"
if errorlevel 1 goto :err_bad_ver
set "VER="
set /p "VER="<"%TMP_VER%"
del /q "%TMP_VER%" >nul 2>&1
if not defined VER goto :err_bad_ver
set "TAG=v%VER%"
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
rem 4 and 5. Verify 4 manifests, README, CHANGELOG and artifact filenames
echo [STEP 1/8] Verifying 4 manifests, README, CHANGELOG and artifact names...
node scripts\verify-release-metadata.mjs --tag "%TAG%"
if errorlevel 1 goto :fail

rem 6. Interactive mode selection (default: [1] Release on Enter)
if defined MODE goto :mode_selected
echo.
echo Select action for MeetDX %TAG%:
echo   [1] Source update + CI verify + Release publish [default]
echo   [2] Source update + CI verify only
echo   [3] Cancel
set "CHOICE="
set /p "CHOICE=Select [1/2/3] [Enter for 1]: "
if "%CHOICE%"=="" set "CHOICE=1"
if "%CHOICE%"=="1" set "MODE=1"
if "%CHOICE%"=="2" set "MODE=2"
if "%CHOICE%"=="3" goto :cancelled
if not defined MODE goto :err_bad_choice
goto :mode_selected

:err_bad_choice
echo [ERROR] Invalid selection: %CHOICE%
goto :fail

:mode_selected
if "%MODE%"=="1" goto :set_mode_release
set "MODE_LABEL=Push + CI Verify Only [%TAG%]"
set "COMMIT_MSG=Update MeetDX %TAG%"
goto :step_git_sync

:set_mode_release
set "MODE_LABEL=Push + CI Verify + Release Publish [%TAG%]"
set "COMMIT_MSG=Release MeetDX %TAG%"

:step_git_sync
rem 7. Verify repository, remote, branch and safely attach fresh ZIP folders to origin/main
echo.
echo [STEP 2/8] Verifying Git repository and syncing with origin/%BRANCH%...
if exist ".git" goto :existing_git

echo [INFO] Fresh extracted ZIP directory detected [.git absent].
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
rem Works safely on BOTH unborn branches [0 commits] and unrelated histories without touching working files!
git symbolic-ref HEAD refs/heads/%BRANCH% || goto :fail
git update-ref refs/heads/%BRANCH% refs/remotes/origin/%BRANCH% || goto :fail
git reset --mixed HEAD >nul 2>&1 || goto :fail

:after_git_sync
rem 8. Check secret and runtime artifact safety BEFORE staging or committing
echo.
echo [STEP 3/8] Checking for secrets, local configs, SQLite DBs and recordings...
node scripts\verify-release-metadata.mjs --check-secrets
if errorlevel 1 goto :fail

rem If release mode, check whether a PUBLISHED release already exists for TAG
set "EXISTING_RELEASE_STATE=none"
if not "%MODE%"=="1" goto :after_rel_state_check
node scripts\verify-ci-for-commit.mjs --mode check-release --repo "%REPO_SLUG%" --tag "%TAG%" > "%TMP_REL%"
if errorlevel 1 goto :err_check_rel
set /p "EXISTING_RELEASE_STATE="<"%TMP_REL%"
del /q "%TMP_REL%" >nul 2>&1
goto :after_rel_state_check

:err_check_rel
del /q "%TMP_REL%" >nul 2>&1
echo [ERROR] Failed to query existing GitHub Releases state for %TAG%.
goto :fail

:after_rel_state_check
if /i not "%EXISTING_RELEASE_STATE%"=="published" goto :show_summary
echo [ERROR] GitHub Release %TAG% is ALREADY PUBLISHED.
echo         Refusing to overwrite a published release. Bump version first.
goto :fail

:show_summary
echo.
echo --------------------------------------------------------------------
echo  Pre-Execution Summary
echo --------------------------------------------------------------------
echo  Mode       : %MODE_LABEL%
echo  Repository : https://github.com/%REPO_SLUG%
echo  Branch     : %BRANCH%
echo  Version    : %TAG%
echo  Commit Msg : %COMMIT_MSG%
echo  Release    : %EXISTING_RELEASE_STATE%
echo --------------------------------------------------------------------
echo [Changed files]
git -c core.quotepath=false status -s
echo --------------------------------------------------------------------

if not "%NON_INTERACTIVE%"=="0" goto :step_commit
set "CONFIRM="
set /p "CONFIRM=Proceed? [Y/N] [Enter for Y]: "
if "%CONFIRM%"=="" set "CONFIRM=Y"
if /i not "%CONFIRM%"=="Y" goto :cancelled

:step_commit
rem 9. Stage, re-verify staged files for secrets, and commit
echo.
echo [STEP 4/8] Staging and committing changes...
set "HAS_CHANGES="
for /f "delims=" %%i in ('git status --porcelain') do set "HAS_CHANGES=1"
if not defined HAS_CHANGES goto :no_new_changes

git add -A || goto :fail
node scripts\verify-release-metadata.mjs --check-staged
if errorlevel 1 goto :staged_secret_fail
git commit -m "%COMMIT_MSG%" || goto :fail
goto :do_push

:staged_secret_fail
git reset >nul 2>&1
goto :fail

:no_new_changes
echo [INFO] Working tree matches HEAD. Skipping new commit.

:do_push
rem 10. Push to main (NEVER force-push)
echo.
echo [STEP 5/8] Pushing %BRANCH% to origin...
git push -u origin %BRANCH% || goto :fail

set "HEAD_SHA="
for /f "delims=" %%h in ('git rev-parse HEAD') do set "HEAD_SHA=%%h"
echo [INFO] Pushed commit SHA: %HEAD_SHA%

rem 11. Wait for and verify ALL CI jobs pass on exact pushed commit SHA
echo.
echo [STEP 6/8] Waiting for CI [ci.yml] on commit %HEAD_SHA%...
node scripts\verify-ci-for-commit.mjs --mode wait-ci --repo "%REPO_SLUG%" --sha "%HEAD_SHA%" --workflow "ci.yml" --min-jobs 10
if errorlevel 1 goto :ci_failed

if "%MODE%"=="2" goto :push_only_success
goto :step_tag

:ci_failed
echo [ERROR] CI did not pass on commit %HEAD_SHA%. Release tag will NOT be created.
goto :fail

:push_only_success
echo.
echo ====================================================================
echo  [SUCCESS] Push and CI verification completed for %TAG%!
echo  Commit : %HEAD_SHA%
echo  Repo   : https://github.com/%REPO_SLUG%
echo ====================================================================
goto :finish_ok

:step_tag
rem 12 and 13. Create and push annotated tag (NEVER delete or recreate existing tag)
echo.
echo [STEP 7/8] Verifying and pushing annotated release tag %TAG%...
set "LOCAL_TAG_SHA="
for /f "delims=" %%t in ('git rev-list -n 1 "%TAG%" 2^>nul') do set "LOCAL_TAG_SHA=%%t"

set "REMOTE_TAG_SHA="
for /f "tokens=1" %%t in ('git ls-remote --tags origin "refs/tags/%TAG%^{}" 2^>nul') do set "REMOTE_TAG_SHA=%%t"
if not defined REMOTE_TAG_SHA for /f "tokens=1" %%t in ('git ls-remote --tags origin "refs/tags/%TAG%" 2^>nul') do set "REMOTE_TAG_SHA=%%t"

if defined REMOTE_TAG_SHA goto :handle_existing_remote_tag
if defined LOCAL_TAG_SHA goto :handle_existing_local_tag

git tag -a "%TAG%" -m "Release MeetDX %TAG%" || goto :fail
goto :push_tag

:handle_existing_remote_tag
if /i "%REMOTE_TAG_SHA%"=="%HEAD_SHA%" goto :trigger_existing_tag_release
echo [ERROR] Remote tag %TAG% already exists on a different commit [%REMOTE_TAG_SHA%].
echo         Refusing to delete or move an existing tag. Bump version instead.
goto :fail

:trigger_existing_tag_release
echo [INFO] Remote tag %TAG% already points to %HEAD_SHA%.
echo [INFO] Triggering release.yml for tag %TAG% [state=%EXISTING_RELEASE_STATE%]...
node scripts\verify-ci-for-commit.mjs --mode dispatch-release --repo "%REPO_SLUG%" --tag "%TAG%" --workflow "release.yml"
if errorlevel 1 goto :fail
goto :watch_release

:handle_existing_local_tag
if /i "%LOCAL_TAG_SHA%"=="%HEAD_SHA%" goto :push_tag
echo [ERROR] Local tag %TAG% already exists on a different commit [%LOCAL_TAG_SHA%].
echo         Refusing to delete or recreate tag %TAG%.
goto :fail

:push_tag
git push origin "%TAG%" || goto :fail
echo [OK] Pushed annotated tag %TAG% to %HEAD_SHA%

:watch_release
rem 14 and 15. Confirm Release Actions launch and display final status + Releases URL
echo.
echo [STEP 8/8] Monitoring Release workflow [release.yml] for %TAG%...
node scripts\verify-ci-for-commit.mjs --mode wait-release --repo "%REPO_SLUG%" --tag "%TAG%" --sha "%HEAD_SHA%" --workflow "release.yml"
if errorlevel 1 goto :fail

echo.
echo ====================================================================
echo  [SUCCESS] MeetDX %TAG% released!
echo  Release Page : https://github.com/%REPO_SLUG%/releases/tag/%TAG%
echo  All Releases : https://github.com/%REPO_SLUG%/releases
echo ====================================================================

:finish_ok
del /q "%TMP_VER%" "%TMP_REL%" >nul 2>&1
if "%NO_PAUSE%"=="0" pause
exit /b 0

:cancelled
del /q "%TMP_VER%" "%TMP_REL%" >nul 2>&1
echo.
echo [INFO] Cancelled by user. No changes were pushed or released.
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
