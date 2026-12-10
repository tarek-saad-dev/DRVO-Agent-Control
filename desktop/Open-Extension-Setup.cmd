@echo off
rem DRVO Agent Control - one-time setup helper (Windows).
rem Opens Chrome and this extension's folder, and copies the folder path to the clipboard.
rem YOU then switch on "Developer mode" and click "Load unpacked" (Chrome requires this to be a
rem human action). Nothing is installed, registered or changed by this script.
setlocal EnableExtensions
for %%I in ("%~dp0..") do set "EXT_DIR=%%~fI"
if not exist "%EXT_DIR%\manifest.json" (
  echo This script must be run from the extracted DRVO folder, not from inside the zip.
  echo Extract the zip first, then run desktop\Open-Extension-Setup.cmd again.
  pause
  exit /b 1
)
call "%~dp0find-chrome.cmd"
if not defined CHROME (
  echo Google Chrome was not found.
  pause
  exit /b 1
)
powershell -NoProfile -Command "Set-Clipboard -Value $env:EXT_DIR" >nul 2>&1
start "" "%CHROME%" %PROFILE_ARG% "chrome://extensions/"
start "" explorer "%EXT_DIR%"
echo.
echo  1. In Chrome, open chrome://extensions ^(type it in the address bar if it did not open^).
echo     Use the Chrome profile in which you are signed in to ChatGPT.
echo  2. Turn on "Developer mode" ^(top right^).
echo  3. Click "Load unpacked", paste ^(Ctrl+V^) the folder path below, press "Select Folder":
echo     "%EXT_DIR%"
echo.
pause
endlocal
