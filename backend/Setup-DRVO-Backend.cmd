@echo off
rem DRVO local backend: setup (database, self-test) and start.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1"
