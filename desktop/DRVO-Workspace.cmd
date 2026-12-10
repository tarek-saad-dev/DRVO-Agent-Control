@echo off
rem DRVO Agent Control - Workspace launcher (Windows).
rem Opens the extension's workspace as an app-style window in your EXISTING Chrome profile.
rem No new browser profile, no extra Chromium install, no security or debug flags.
rem Optional: write your Chrome profile folder name (e.g. Default or Profile 1) as the only line of
rem desktop\chrome-profile.txt to always open the profile in which DRVO is installed.
setlocal EnableExtensions
set "EXT_ID=eonbilgoipcmbfneflamndjcbifckpmc"
call "%~dp0find-chrome.cmd"
if not defined CHROME (
  echo Google Chrome was not found. Open the DRVO side panel from Chrome instead ^(Alt+Shift+D^).
  pause
  exit /b 1
)
rem If Chrome is not running for THIS user yet, start it normally first and give it a moment to
rem load your profile and extensions; then hand the workspace window to the running browser.
tasklist /FI "IMAGENAME eq chrome.exe" /FI "USERNAME eq %USERDOMAIN%\%USERNAME%" /NH 2>nul | find /I "chrome.exe" >nul
if errorlevel 1 (
  start "" "%CHROME%" %PROFILE_ARG%
  ping -n 5 127.0.0.1 >nul
)
start "" "%CHROME%" %PROFILE_ARG% --app="chrome-extension://%EXT_ID%/src/ui/sidepanel.html?view=workspace"
endlocal
