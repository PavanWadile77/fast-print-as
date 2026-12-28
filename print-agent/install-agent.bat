@echo off
setlocal
cd /d "%~dp0"

echo =====================================================
echo   FastPrint Windows Print Agent Installer
echo =====================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [FastPrint] Node.js 18+ was not found on this PC.
  where winget >nul 2>nul
  if not errorlevel 1 (
    choice /C YN /N /M "Install Node.js LTS automatically via winget? [Y/N]: "
    if not errorlevel 2 (
      winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
      echo.
      echo [FastPrint] If Node.js just finished installing, close this window and double-click install-agent.bat again so PATH refreshes.
      pause
      exit /b 0
    )
  )
  echo Install Node.js 18 LTS or newer from https://nodejs.org/ and re-run install-agent.bat.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [FastPrint] Installing Windows Print Agent dependencies...
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    echo [FastPrint] Dependency installation failed. Check internet connection and try again.
    pause
    exit /b 1
  )
)

set "FORCE_PAIR=0"
if /I "%~1"=="/pair" set "FORCE_PAIR=1"
if /I "%~1"=="--pair" set "FORCE_PAIR=1"

if "%FORCE_PAIR%"=="1" goto do_pair
if not exist ".device.json" goto do_pair
goto ask_autostart

:do_pair
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pair-agent.ps1"
if errorlevel 1 (
  echo.
  echo [FastPrint] Pairing did not complete. Double-click install-agent.bat to retry.
  pause
  exit /b 1
)

:ask_autostart
echo.
choice /C YN /N /T 15 /D Y /M "Start FastPrint Print Agent automatically when Windows signs in? [Y/N, auto-Y in 15s]: "
if not errorlevel 2 (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-autostart.ps1"
)

echo.
echo [FastPrint] Launching FastPrint Print Agent...
call "%~dp0start-agent.bat"
