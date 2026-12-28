@echo off
setlocal
pushd "%~dp0"
chcp 65001 >nul 2>nul

if /I "%~1"=="/cli" goto run_cli_setup
if /I "%~1"=="--cli" goto run_cli_setup
if /I "%~1"=="/pair" goto run_cli_setup
if /I "%~1"=="--pair" goto run_cli_setup
if exist "FastPrint-Print-Agent-Setup.exe" (
  echo [FastPrint] Launching FastPrint Setup Wizard...
  start "" "%~dp0FastPrint-Print-Agent-Setup.exe"
  popd
  exit /b 0
)
if exist "..\FastPrint-Print-Agent-Setup.exe" (
  echo [FastPrint] Launching FastPrint Setup Wizard...
  start "" "%~dp0..\FastPrint-Print-Agent-Setup.exe"
  popd
  exit /b 0
)

:run_cli_setup
echo =====================================================
echo   FastPrint Windows Print Agent Installer
echo =====================================================
echo.

set "NODE_DIR="
if exist "resolve-node.ps1" (
  for /f "usebackq tokens=1 delims=|" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -File ".\resolve-node.ps1" 2^>nul`) do set "NODE_DIR=%%A"
)
if not defined NODE_DIR (
  echo [FastPrint] Checking / installing Node.js LTS runtime ^(no Admin rights required^)...
  if exist "resolve-node.ps1" (
    powershell -NoProfile -ExecutionPolicy Bypass -File ".\resolve-node.ps1" -InstallIfMissing
    for /f "usebackq tokens=1 delims=|" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -File ".\resolve-node.ps1" 2^>nul`) do set "NODE_DIR=%%A"
  )
)
if defined NODE_DIR (
  set "PATH=%NODE_DIR%;%PATH%"
) else (
  if exist "%LOCALAPPDATA%\FastPrint\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\FastPrint\nodejs;%PATH%"
  if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
)

where node >nul 2>nul
if errorlevel 1 (
  echo [FastPrint] Node.js 18+ could not be configured automatically.
  echo Check internet connectivity or install Node.js LTS manually from https://nodejs.org/ and re-run install-agent.bat.
  popd
  pause
  exit /b 1
)

node -e "const maj=Number(process.versions.node.split('.')[0]); console.log('[FastPrint] Using Node.js '+process.version); if(maj<18) process.exit(1);"
if errorlevel 1 (
  echo [FastPrint] Node.js 18+ is required.
  popd
  pause
  exit /b 1
)

set "DEPS_OK=0"
if exist "node_modules" (
  node -e "require('@supabase/supabase-js'); require('pdf-lib'); require('pdf-to-printer'); require('firebase-admin');" >nul 2>nul
  if not errorlevel 1 set "DEPS_OK=1"
)
if "%DEPS_OK%"=="0" (
  echo [FastPrint] Installing Windows Print Agent dependencies...
  if exist "package-lock.json" (
    call npm ci --omit=dev --no-audit --no-fund
  )
  if errorlevel 1 (
    echo [FastPrint] Clean install retry via npm install...
    if exist "node_modules" rmdir /s /q "node_modules" >nul 2>nul
    call npm install --omit=dev --no-audit --no-fund
  )
  if errorlevel 1 (
    echo [FastPrint] Dependency installation failed. Check internet/proxy settings and retry.
    popd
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
  popd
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
popd
