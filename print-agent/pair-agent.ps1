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
$agentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $agentDir

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "[FastPrint] Node.js 18+ is required. Install from https://nodejs.org/" -ForegroundColor Red
  exit 1
}

if (-not (Test-Path (Join-Path $agentDir "node_modules"))) {
  Write-Host "[FastPrint] Installing Print Agent dependencies..." -ForegroundColor Cyan
  & npm install --omit=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[FastPrint] npm install failed." -ForegroundColor Red
    exit 1
  }
}

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  FastPrint Windows Print Agent - Shop Pairing" -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "1. Sign in to FastPrint Shop Owner Dashboard in your browser."
Write-Host "2. Open Print Settings -> Connect This Windows PC."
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

$code = ($code -replace '\s+', '').ToUpperInvariant()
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
  Write-Host "[FastPrint] Pairing failed. Check the code and generate a new one if expired." -ForegroundColor Red
  exit $exitCode
}

Write-Host ""
Write-Host "[FastPrint] PC paired successfully! You can now start the Print Agent." -ForegroundColor Green
exit 0
