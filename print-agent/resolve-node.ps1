<#
.SYNOPSIS
Locates a compatible Node.js (>= 18) + npm runtime on Windows without relying solely on PATH or winget.
Can optionally install the official signed Node.js LTS Windows x64 archive (SHA-256 verified)
into %LOCALAPPDATA%\FastPrint\nodejs without Administrator privileges.
#>
param(
  [switch]$InstallIfMissing,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13

function Get-NodeVersionMajor {
  param([string]$NodeExe)
  if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe)) { return $null }
  try {
    $ver = (& $NodeExe -p "process.versions.node" 2>$null | Out-String).Trim()
    if ($ver -match '^(\d+)\.') {
      return [PSCustomObject]@{ Version = "v$ver"; Major = [int]$Matches[1] }
    }
  } catch {}
  return $null
}

function Find-CompatibleNode {
  $candidates = New-Object System.Collections.Generic.List[string]
  $localRuntime = Join-Path $env:LOCALAPPDATA "FastPrint\nodejs\node.exe"
  $candidates.Add($localRuntime)

  $cmdNode = Get-Command node -ErrorAction SilentlyContinue
  if ($cmdNode -and $cmdNode.Source) { $candidates.Add($cmdNode.Source) }

  if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles "nodejs\node.exe")) }
  if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe")) }
  if ($env:LOCALAPPDATA) { $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")) }
  if ($env:USERPROFILE) { $candidates.Add((Join-Path $env:USERPROFILE "scoop\apps\nodejs-lts\current\node.exe")) }

  try {
    $regMach = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $regUser = [Environment]::GetEnvironmentVariable("Path", "User")
    foreach ($seg in (($regUser + ";" + $regMach) -split ";")) {
      $clean = ([string]$seg).Trim().Trim('"')
      if ($clean) { $candidates.Add((Join-Path $clean "node.exe")) }
    }
  } catch {}

  $seen = @{}
  foreach ($cand in $candidates) {
    if ([string]::IsNullOrWhiteSpace($cand)) { continue }
    $norm = $cand.ToLowerInvariant()
    if ($seen.ContainsKey($norm)) { continue }
    $seen[$norm] = $true

    $info = Get-NodeVersionMajor -NodeExe $cand
    if ($info -and $info.Major -ge 18) {
      $dir = Split-Path -Parent $cand
      $npmCli = Join-Path $dir "node_modules\npm\bin\npm-cli.js"
      $npmCmd = Join-Path $dir "npm.cmd"
      if ((Test-Path -LiteralPath $npmCli) -or (Test-Path -LiteralPath $npmCmd)) {
        return [PSCustomObject]@{
          Found   = $true
          NodeExe = $cand
          NodeDir = $dir
          NpmCli  = if (Test-Path -LiteralPath $npmCli) { $npmCli } else { "" }
          NpmCmd  = if (Test-Path -LiteralPath $npmCmd) { $npmCmd } else { "" }
          Version = $info.Version
          Major   = $info.Major
        }
      }
    }
  }
  return [PSCustomObject]@{ Found = $false; NodeExe = ""; NodeDir = ""; NpmCli = ""; NpmCmd = ""; Version = ""; Major = 0 }
}

function Install-PortableNodeLts {
  $arch = if ([Environment]::Is64BitOperatingSystem) { "x64" } else { "x86" }
  $baseUrl = "https://nodejs.org/dist/latest-v22.x"
  $shaUrl = "$baseUrl/SHASUMS256.txt"
  $shaResp = (Invoke-WebRequest -Uri $shaUrl -UseBasicParsing -TimeoutSec 25).Content
  $targetRegex = "^([a-fA-F0-9]{64})\s+(node-v22\.\d+\.\d+-win-$arch\.zip)\s*$"
  $expectedHash = ""
  $archiveName = ""
  foreach ($line in ($shaResp -split "`r?`n")) {
    if ($line -match $targetRegex) {
      $expectedHash = $Matches[1].ToLowerInvariant()
      $archiveName = $Matches[2]
      break
    }
  }
  if (-not $archiveName -or -not $expectedHash) {
    throw "Could not locate official Node.js v22 LTS archive entry in SHASUMS256.txt."
  }

  $tmpDir = Join-Path $env:TEMP ("fastprint-node-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
  New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
  try {
    $zipPath = Join-Path $tmpDir $archiveName
    $extractRoot = Join-Path $tmpDir "ext"
    Invoke-WebRequest -Uri "$baseUrl/$archiveName" -OutFile $zipPath -UseBasicParsing -TimeoutSec 120

    $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
      throw "Node.js download SHA-256 verification failed ($actualHash != $expectedHash)."
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractRoot)
    $innerDir = Get-ChildItem -LiteralPath $extractRoot -Directory | Select-Object -First 1
    if (-not $innerDir -or -not (Test-Path -LiteralPath (Join-Path $innerDir.FullName "node.exe"))) {
      throw "Downloaded Node.js archive did not contain node.exe."
    }

    $destRoot = Join-Path $env:LOCALAPPDATA "FastPrint\nodejs"
    $destStage = Join-Path $env:LOCALAPPDATA "FastPrint\nodejs.staging"
    if (Test-Path -LiteralPath $destStage) { Remove-Item -LiteralPath $destStage -Recurse -Force }
    New-Item -ItemType Directory -Path (Split-Path -Parent $destRoot) -Force | Out-Null
    Move-Item -LiteralPath $innerDir.FullName -Destination $destStage
    if (Test-Path -LiteralPath $destRoot) { Remove-Item -LiteralPath $destRoot -Recurse -Force }
    Move-Item -LiteralPath $destStage -Destination $destRoot
  } finally {
    if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

$found = Find-CompatibleNode
if (-not $found.Found -and $InstallIfMissing) {
  $installed = $false
  $lastErr = ""
  try {
    Install-PortableNodeLts
    $found = Find-CompatibleNode
    $installed = $found.Found
  } catch {
    $lastErr = $_.Exception.Message
  }

  if (-not $installed -and (Get-Command winget -ErrorAction SilentlyContinue)) {
    try {
      & winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements | Out-Null
      $found = Find-CompatibleNode
      $installed = $found.Found
    } catch {
      if (-not $lastErr) { $lastErr = $_.Exception.Message }
    }
  }

  if (-not $found.Found) {
    $errMsg = if ($lastErr) { $lastErr } else { "Node.js 18+ setup failed." }
    if ($Json) {
      Write-Output (@{ Found = $false; Error = $errMsg } | ConvertTo-Json -Compress)
    } else {
      Write-Error $errMsg
    }
    exit 1
  }
}

if ($Json) {
  Write-Output ($found | ConvertTo-Json -Compress)
} else {
  if ($found.Found) {
    Write-Output "$($found.NodeDir)|$($found.NodeExe)|$($found.Version)"
  } else {
    exit 1
  }
}
