<#
.SYNOPSIS
Pairs this Windows PC with a FastPrint Shop using a 1-time Pairing Code.
#>
param(
  [string]$PairingCode = "",
  [string]$DeviceName = "",
  [string]$GatewayUrl = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$agentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $agentDir

$resolveScript = Join-Path $agentDir "resolve-node.ps1"
if (Test-Path -LiteralPath $resolveScript) {
  $nodeLine = (& powershell -NoProfile -ExecutionPolicy Bypass -File $resolveScript 2>$null | Out-String).Trim()
  if (-not $nodeLine) {
    Write-Host "[FastPrint] Installing Node.js LTS runtime..." -ForegroundColor Cyan
    & powershell -NoProfile -ExecutionPolicy Bypass -File $resolveScript -InstallIfMissing
    $nodeLine = (& powershell -NoProfile -ExecutionPolicy Bypass -File $resolveScript 2>$null | Out-String).Trim()
  }
  if ($nodeLine) {
    $parts = $nodeLine -split '\|'
    if ($parts[0]) { $env:PATH = "$($parts[0]);$env:PATH" }
  }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "[FastPrint] Node.js 18+ is required. Run FastPrint-Print-Agent-Setup.exe or install from https://nodejs.org/" -ForegroundColor Red
  exit 1
}

$depsOk = $false
if (Test-Path -LiteralPath (Join-Path $agentDir "node_modules")) {
  & node -e "require('@supabase/supabase-js'); require('pdf-lib'); require('pdf-to-printer'); require('firebase-admin');" 2>$null
  if ($LASTEXITCODE -eq 0) { $depsOk = $true }
}
if (-not $depsOk) {
  Write-Host "[FastPrint] Installing Print Agent dependencies..." -ForegroundColor Cyan
  if (Test-Path -LiteralPath (Join-Path $agentDir "package-lock.json")) {
    & npm ci --omit=dev --no-audit --no-fund
  } else {
    & npm install --omit=dev --no-audit --no-fund
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[FastPrint] npm install failed. Check internet connection or proxy settings." -ForegroundColor Red
    exit 1
  }
}

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  FastPrint Windows Print Agent - Shop Pairing" -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "1. Sign in to FastPrint Shop Owner Dashboard (https://fast-print-shop.web.app)."
Write-Host "2. Open Print Settings -> Connect a Windows PC."
Write-Host "3. Click 'Generate Pairing Code' and enter it below."
Write-Host ""

$code = [string]$PairingCode
$code = ($code -replace '\s+', '').ToUpperInvariant()
while ([string]::IsNullOrWhiteSpace($code)) {
  $rawInput = [string](Read-Host "Enter 1-time Pairing Code (e.g. FP-ABCD-EFGH)")
  $code = ($rawInput -replace '\s+', '').ToUpperInvariant()
  if ([string]::IsNullOrWhiteSpace($code)) {
    Write-Host "Pairing code cannot be empty." -ForegroundColor Yellow
  }
}

if (-not ($code -match '^[A-Z0-9-]{6,24}$')) {
  Write-Host "Invalid pairing code format. Expected format like FP-ABCD-EFGH." -ForegroundColor Red
  exit 1
}

$nameVal = if ([string]::IsNullOrWhiteSpace($DeviceName)) { $env:COMPUTERNAME } else { $DeviceName.Trim() }
$argsList = @("agent.js", "--pair", $code, "--pair-only", "--name", $nameVal)
if (-not [string]::IsNullOrWhiteSpace($GatewayUrl)) {
  $argsList += @("--gateway", $GatewayUrl.Trim())
}

& node @argsList
$exitCode = $LASTEXITCODE
if ($exitCode -ne 0) {
  Write-Host ""
  Write-Host "[FastPrint] Pairing failed. Verify the code has not expired, check internet connectivity, and generate a new code if needed." -ForegroundColor Red
  exit $exitCode
}

Write-Host ""
Write-Host "[FastPrint] PC paired successfully! You can now start the Print Agent." -ForegroundColor Green
exit 0
