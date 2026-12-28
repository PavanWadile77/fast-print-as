@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [FastPrint] Node.js is not installed or not in PATH. Install Node.js 18+ from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [FastPrint] Installing Print Agent dependencies...
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    echo [FastPrint] Dependency installation failed.
    pause
    exit /b 1
  )
)

set "AGENT_ARGS="
if /I "%~1"=="/admin" set "AGENT_ARGS=--admin"
if /I "%~1"=="--admin" set "AGENT_ARGS=--admin"
if defined AGENT_ARGS goto ensure_admin_env

if /I "%~1"=="/pair" goto start_pair_mode
if /I "%~1"=="--pair" goto start_pair_mode

if exist ".device.json" goto start_device_mode
if exist ".env" if exist "setup-agent.js" goto check_admin_mode
if exist ".env" goto check_legacy_env
goto start_pair_mode

:ensure_admin_env
if not exist ".env" if exist ".env.example" (
  copy ".env.example" ".env" >nul
  echo [FastPrint] Created print-agent\.env from .env.example.
)
if exist "setup-agent.js" goto check_admin_mode
echo [FastPrint] Starting in explicit Direct Admin Mode (--admin)...
goto start_agent_loop

:check_legacy_env
echo [FastPrint] Found .env without .device.json. Starting Direct Admin Mode...
goto start_agent_loop

:check_admin_mode
node setup-agent.js --validate-all >nul 2>nul
if not errorlevel 1 (
  echo [FastPrint] Admin Direct Mode validated.
  goto start_agent_loop
)
echo [FastPrint] Completing local Admin Mode setup and credential checks...
powershell -NoProfile -ExecutionPolicy Bypass -File ".\setup-agent.ps1"
if errorlevel 1 (
  echo.
  echo [FastPrint] Validation summary:
  node setup-agent.js --validate-all
  echo.
  echo [FastPrint] Setup incomplete. Resolve the missing or revoked credential^(s^) above and re-run start-agent.bat /admin.
  pause
  exit /b 1
)
goto start_agent_loop

:start_device_mode
echo [FastPrint] SaaS Device credentials found ^(.device.json^). Connecting in Gateway Mode...
goto start_agent_loop

:start_pair_mode
echo [FastPrint] No paired device ^(.device.json^) found. Starting Shop Pairing...
powershell -NoProfile -ExecutionPolicy Bypass -File ".\pair-agent.ps1"
if errorlevel 1 (
  echo [FastPrint] Pairing did not complete. Generate a code in Owner Dashboard -^> Print Settings and try again.
  pause
  exit /b 1
)

:start_agent_loop
echo [FastPrint] Starting Windows Print Agent from "%cd%"...
:loop
node agent.js %AGENT_ARGS%
set "EXIT_CODE=%errorlevel%"
if "%EXIT_CODE%"=="0" (
  echo [FastPrint] Print Agent stopped cleanly.
  pause
  exit /b 0
)
if "%EXIT_CODE%"=="2" (
  echo.
  echo [FastPrint] Authentication or configuration stopped the agent ^(exit code 2^).
  echo [FastPrint] If this PC was revoked or needs a new pairing code, run pair-agent.ps1 or install-agent.bat /pair.
  if defined AGENT_ARGS echo [FastPrint] For Direct Admin Mode issues, check .env and service-account.json then re-run start-agent.bat /admin.
  pause
  exit /b 2
)

echo [FastPrint] Agent exited with code %EXIT_CODE%. Reconnecting in 10 seconds... ^(Press Ctrl+C to stop^)
timeout /t 10 /nobreak >nul
goto loop
