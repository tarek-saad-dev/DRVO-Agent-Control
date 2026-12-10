@echo off
rem DRVO - one launcher: starts the backend if needed, checks readiness, opens the Execution Center.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0backend\scripts\launcher.ps1" %*
echo.
echo (this window closes in 15 seconds)
timeout /t 15 >nul
