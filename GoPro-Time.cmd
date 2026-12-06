@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 22 or newer, then run GoPro-Time.cmd again.
  echo https://nodejs.org/
  pause
  exit /b 1
)
node "%~dp0GoPro-Time.cjs" --open %*
pause
