@echo off
rem DRVO local backend: start in the background (no window).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1"
timeout /t 3 >nul
