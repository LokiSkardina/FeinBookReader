@echo off
setlocal
cd /d "%~dp0"
where.exe node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH.
  pause
  exit /b 1
)
node.exe server.mjs --open
if errorlevel 1 pause
