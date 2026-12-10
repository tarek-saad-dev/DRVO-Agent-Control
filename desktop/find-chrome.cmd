@echo off
rem Shared helper: sets CHROME to chrome.exe and PROFILE_ARG from desktop\chrome-profile.txt (optional).
rem Called by DRVO-Workspace.cmd and Open-Extension-Setup.cmd (no setlocal: results go to the caller).
set "CHROME="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not defined CHROME call :from_registry HKCU
if not defined CHROME call :from_registry HKLM
set "CHROME_PROFILE="
set "PROFILE_ARG="
if exist "%~dp0chrome-profile.txt" set /p CHROME_PROFILE=<"%~dp0chrome-profile.txt"
if defined CHROME_PROFILE set "PROFILE_ARG=--profile-directory="%CHROME_PROFILE%""
exit /b 0

:from_registry
set "REGLINE="
for /f "tokens=*" %%L in ('reg query "%~1\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe" /ve 2^>nul ^| find "REG_SZ"') do set "REGLINE=%%L"
if not defined REGLINE exit /b 0
set "REGLINE=%REGLINE:*REG_SZ=%"
set "REGLINE=%REGLINE:"=%"
for /f "tokens=*" %%T in ("%REGLINE%") do set "CHROME=%%T"
if defined CHROME if not exist "%CHROME%" set "CHROME="
exit /b 0
