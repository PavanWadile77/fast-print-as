<#
.SYNOPSIS
Installs or removes Windows automatic logon startup for the FastPrint Print Agent.
#>
param(
  [switch]$Uninstall,
  [switch]$VisibleWindow
)

$ErrorActionPreference = "Stop"
$agentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$batPath = Join-Path $agentDir "start-agent.bat"
$envPath = Join-Path $agentDir ".env"
$deviceCredPath = Join-Path $agentDir ".device.json"
$taskName = "FastPrintPrintAgent"
$startupDir = [Environment]::GetFolderPath("Startup")
$vbsLauncher = Join-Path $agentDir "run-agent-hidden.vbs"
$startupLnk = Join-Path $startupDir "FastPrint Print Agent.vbs"

if ($Uninstall) {
  try {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  } catch {}
  if (Test-Path $startupLnk) { Remove-Item $startupLnk -Force }
  if (Test-Path $vbsLauncher) { Remove-Item $vbsLauncher -Force }
  Write-Host "Removed FastPrint Print Agent automatic Windows startup." -ForegroundColor Green
  exit 0
}

if (-not (Test-Path $batPath)) {
  throw "Could not find $batPath"
}
if (-not (Test-Path $deviceCredPath) -and -not (Test-Path $envPath)) {
  Write-Warning "Print Agent is not paired yet. Run install-agent.bat or pair-agent.ps1 (SaaS mode), or configure .env (Admin mode)."
}

$winStyle = if ($VisibleWindow) { 1 } else { 0 }
$vbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "$agentDir"
WshShell.Run """$batPath""", $winStyle, False
"@
Set-Content -Path $vbsLauncher -Value $vbsContent -Encoding ASCII

$registeredTask = $false
try {
  $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbsLauncher`"" -WorkingDirectory $agentDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "Starts the FastPrint Windows Print Agent in the background on logon." -Force | Out-Null
  $registeredTask = $true
  Write-Host "Registered Windows Scheduled Task '$taskName' to start automatically at logon." -ForegroundColor Green
} catch {
  # Fallback to current-user Startup folder when Task Scheduler registration is restricted
  Copy-Item -Path $vbsLauncher -Destination $startupLnk -Force
  Write-Host "Added hidden startup launcher to user Startup folder: $startupLnk" -ForegroundColor Green
}

Write-Host "To remove auto-start later, run: powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1 -Uninstall"
if ($registeredTask) {
  Write-Host "To start immediately right now without waiting for reboot: Start-ScheduledTask -TaskName '$taskName'"
}
