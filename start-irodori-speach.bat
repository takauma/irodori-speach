@echo off
rem Irodori Speach launcher. Double-click to start.
rem The actual steps are in scripts\start.ps1 (kept there so Japanese messages display correctly).
rem Arguments given to this file are passed on to webapp\server.py (e.g. --port 8000).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" %*
if errorlevel 1 pause
