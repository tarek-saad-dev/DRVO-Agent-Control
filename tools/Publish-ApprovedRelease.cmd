@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Publish-ApprovedRelease.ps1"
if errorlevel 1 echo Publisher stopped. Inspect the result above.
pause
