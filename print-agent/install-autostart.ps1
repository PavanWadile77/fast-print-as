<#
.SYNOPSIS
Installs, checks status, or removes Windows automatic logon startup for FastPrint Print Agent.
Works on standard non-admin accounts and supports paths containing spaces and non-English characters.
#>
param(
  [switch]$Uninstall,
  [switch]$Status,
  [switch]$VisibleWindow
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$agentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$guiExePath = Join-Path $agentDir "FastPrint-Print-Agent.exe"
$batPath = Join-Path $agentDir "start-agent.bat"
$envPath = Join-Path $agentDir ".env"
$deviceCredPath = Join-Path $agentDir ".device.json"
$taskName = "FastPrintPrintAgent"
$runKeyPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$runValueName = "FastPrintPrintAgent"
$startupDir = [Environment]::GetFolderPath("Startup")
$startupLnk = Join-Path $startupDir "FastPrint Print Agent.lnk"
$legacyVbs = Join-Path $agentDir "run-agent-hidden.vbs"
$legacyStartupVbs = Join-Path $startupDir "FastPrint Print Agent.vbs"

if ($Status) {
  $hasRunKey = $false
  try {
    $reg = Get-ItemProperty -Path $runKeyPath -Name $runValueName -ErrorAction SilentlyContinue
    if ($reg -and $reg.$runValueName) { $hasRunKey = $true }
  } catch {}
  $hasStartupLnk = (Test-Path -LiteralPath $startupLnk)
  $hasTask = $false
  try {
    $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($t) { $hasTask = $true }
  } catch {}
  Write-Output (@{
    enabled = ($hasRunKey -or $hasStartupLnk -or $hasTask)
    runKey = $hasRunKey
    startupShortcut = $hasStartupLnk
    scheduledTask = $hasTask
  } | ConvertTo-Json -Compress)
  exit 0
}

if ($Uninstall) {
  try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue } catch {}
  try { Remove-ItemProperty -Path $runKeyPath -Name $runValueName -ErrorAction SilentlyContinue } catch {}
  if (Test-Path -LiteralPath $startupLnk) { Remove-Item -LiteralPath $startupLnk -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $legacyVbs) { Remove-Item -LiteralPath $legacyVbs -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $legacyStartupVbs) { Remove-Item -LiteralPath $legacyStartupVbs -Force -ErrorAction SilentlyContinue }
  Write-Host "Removed FastPrint Print Agent automatic Windows startup." -ForegroundColor Green
  exit 0
}

if (-not (Test-Path -LiteralPath $guiExePath) -and -not (Test-Path -LiteralPath $batPath)) {
  throw "Could not find FastPrint Print Agent executable or start-agent.bat in $agentDir"
}
if (-not (Test-Path -LiteralPath $deviceCredPath) -and -not (Test-Path -LiteralPath $envPath)) {
  Write-Warning "Print Agent is not paired yet. Run FastPrint-Print-Agent-Setup.exe or pair-agent.ps1 first."
}

# Remove legacy ASCII VBS files that corrupt Unicode user paths
if (Test-Path -LiteralPath $legacyVbs) { Remove-Item -LiteralPath $legacyVbs -Force -ErrorAction SilentlyContinue }
if (Test-Path -LiteralPath $legacyStartupVbs) { Remove-Item -LiteralPath $legacyStartupVbs -Force -ErrorAction SilentlyContinue }

$useGuiExe = Test-Path -LiteralPath $guiExePath
$targetExe = if ($useGuiExe) { $guiExePath } else { "cmd.exe" }
$targetArgs = if ($useGuiExe) { "--background" } else { "/c `"`"$batPath`"`"" }
$winStyle = if ($VisibleWindow) { 1 } else { 7 }

# 1. Always install standard-user-safe Startup shortcut (.lnk handles spaces + Unicode paths reliably)
if (-not (Test-Path -LiteralPath $startupDir)) {
  New-Item -ItemType Directory -Path $startupDir -Force | Out-Null
}
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($startupLnk)
$sc.TargetPath = $targetExe
$sc.Arguments = $targetArgs
$sc.WorkingDirectory = $agentDir
$sc.WindowStyle = $winStyle
$sc.Description = "FastPrint Print Agent"
$sc.Save()

# 2. Register HKCU Run value only if needed when Startup shortcut wasn't created, or mirror cleanly for Reliability
try {
  if (-not (Test-Path -LiteralPath $runKeyPath)) {
    New-Item -Path $runKeyPath -Force | Out-Null
  }
  if ($useGuiExe) {
    Set-ItemProperty -Path $runKeyPath -Name $runValueName -Value "`"$guiExePath`" --background" -Force
  }
} catch {}

# 3. Clean up any broken legacy ScheduledTask under non-admin/Microsoft account and optionally register if permitted
try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue } catch {}
if ($useGuiExe) {
  try {
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $action = New-ScheduledTaskAction -Execute $guiExePath -Argument "--background" -WorkingDirectory $agentDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "Starts FastPrint Print Agent cleanly at Windows logon." -Force | Out-Null
  } catch {
    # Standard non-admin users still succeed cleanly via Startup shortcut + HKCU Run above
  }
}

Write-Host "Configured FastPrint Print Agent to start automatically at Windows sign-in." -ForegroundColor Green
Write-Host "To disable auto-start later, run: powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1 -Uninstall"
