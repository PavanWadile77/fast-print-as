<#
.SYNOPSIS
Interactive local Print Agent setup validator for Windows.
Never prints or transmits private keys outside print-agent\.env and secrets\.
#>
param(
  [switch]$NonInteractive
)

$ErrorActionPreference = "Stop"
$agentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $agentDir
$secretsDir = Join-Path $rootDir "secrets"
$targetCredPath = Join-Path $secretsDir "service-account.json"
$envPath = Join-Path $agentDir ".env"
$envExamplePath = Join-Path $agentDir ".env.example"

function Set-EnvValue {
  param([string]$FilePath, [string]$Key, [string]$Value)
  $lines = if (Test-Path $FilePath) { Get-Content -Path $FilePath -Encoding UTF8 } else { @() }
  $found = $false
  $updated = @()
  foreach ($line in $lines) {
    if ($line -match "^\s*$([regex]::Escape($Key))\s*=") {
      $updated += "$Key=$Value"
      $found = $true
    } else {
      $updated += $line
    }
  }
  if (-not $found) {
    $updated += "$Key=$Value"
  }
  [System.IO.File]::WriteAllLines($FilePath, $updated, (New-Object System.Text.UTF8Encoding($false)))
}

function Show-SecretPrompt {
  param([string]$Title, [string]$PromptText)
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $form = New-Object System.Windows.Forms.Form
  $form.Text = $Title
  $form.Size = New-Object System.Drawing.Size(500, 215)
  $form.StartPosition = "CenterScreen"
  $form.TopMost = $true
  $lbl = New-Object System.Windows.Forms.Label
  $lbl.Text = $PromptText
  $lbl.Location = New-Object System.Drawing.Point(14, 14)
  $lbl.Size = New-Object System.Drawing.Size(460, 68)
  $form.Controls.Add($lbl)
  $tb = New-Object System.Windows.Forms.TextBox
  $tb.UseSystemPasswordChar = $true
  $tb.Location = New-Object System.Drawing.Point(14, 88)
  $tb.Size = New-Object System.Drawing.Size(456, 26)
  $form.Controls.Add($tb)
  $okBtn = New-Object System.Windows.Forms.Button
  $okBtn.Text = "Save Locally"
  $okBtn.DialogResult = [System.Windows.Forms.DialogResult]::OK
  $okBtn.Location = New-Object System.Drawing.Point(286, 130)
  $okBtn.Size = New-Object System.Drawing.Size(96, 30)
  $form.Controls.Add($okBtn)
  $cancelBtn = New-Object System.Windows.Forms.Button
  $cancelBtn.Text = "Cancel"
  $cancelBtn.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
  $cancelBtn.Location = New-Object System.Drawing.Point(390, 130)
  $cancelBtn.Size = New-Object System.Drawing.Size(76, 30)
  $form.Controls.Add($cancelBtn)
  $form.AcceptButton = $okBtn
  $form.CancelButton = $cancelBtn
  if ($form.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    return $tb.Text.Trim()
  }
  return ""
}

Set-Location $agentDir

if (-not (Test-Path (Join-Path $agentDir "node_modules"))) {
  Write-Host "[FastPrint] Installing Print Agent dependencies..." -ForegroundColor Cyan
  npm install
  if ($LASTEXITCODE -ne 0) { exit 1 }
}

if (-not (Test-Path $envPath) -and (Test-Path $envExamplePath)) {
  Copy-Item -Path $envExamplePath -Destination $envPath
  Write-Host "[FastPrint] Created print-agent\.env from .env.example" -ForegroundColor Green
}

$valInit = node (Join-Path $agentDir "setup-agent.js") --validate-all | ConvertFrom-Json

if ((-not $valInit.checks.serviceAccount -or -not $valInit.checks.serviceAccountActive -or -not $valInit.checks.firebaseConnection) -and -not $NonInteractive) {
  $downloadsDir = Join-Path $env:USERPROFILE "Downloads"
  $candidates = @()
  if (Test-Path $downloadsDir) {
    $candidates = Get-ChildItem -Path $downloadsDir -Filter "fastprint-app-2026-*.json" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending
  }
  $activeCandidate = $null
  foreach ($cand in $candidates) {
    $candOut = node (Join-Path $agentDir "setup-agent.js") --check-candidate $cand.FullName
    if ($LASTEXITCODE -eq 0) {
      $candObj = $candOut | ConvertFrom-Json
      if ($candObj.active) {
        $activeCandidate = $cand.FullName
        break
      }
    }
  }

  Add-Type -AssemblyName System.Windows.Forms
  $selectedPath = ""
  if ($activeCandidate) {
    $reason = if ($valInit.checks.serviceAccount -and -not $valInit.checks.serviceAccountActive) {
      "The current secrets\service-account.json key is revoked or deleted.`n`n"
    } else { "" }
    $ans = [System.Windows.Forms.MessageBox]::Show(
      "${reason}Found an ACTIVE Firebase service-account JSON in Downloads:`n$activeCandidate`n`nCopy it into D:\fastprint-supabase\secrets\service-account.json?",
      "FastPrint Firebase Setup",
      [System.Windows.Forms.MessageBoxButtons]::YesNo,
      [System.Windows.Forms.MessageBoxIcon]::Question
    )
    if ($ans -eq [System.Windows.Forms.DialogResult]::Yes) {
      $selectedPath = $activeCandidate
    }
  }
  if (-not $selectedPath) {
    $dlg = New-Object System.Windows.Forms.OpenFileDialog
    $dlg.Title = "Select ACTIVE Firebase Admin Service Account JSON (fastprint-app-2026)"
    $dlg.Filter = "JSON files (*.json)|*.json"
    if (Test-Path $downloadsDir) { $dlg.InitialDirectory = $downloadsDir }
    if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
      $selectedPath = $dlg.FileName
    }
  }
  if ($selectedPath) {
    New-Item -ItemType Directory -Path $secretsDir -Force | Out-Null
    Copy-Item -Path $selectedPath -Destination $targetCredPath -Force
    Set-EnvValue -FilePath $envPath -Key "GOOGLE_APPLICATION_CREDENTIALS" -Value "../secrets/service-account.json"
    Write-Host "[FastPrint] Updated secrets\service-account.json locally." -ForegroundColor Green
  }
}

$checkJson = node (Join-Path $agentDir "setup-agent.js") | ConvertFrom-Json

if (-not $checkJson.shopIdConfigured -and $checkJson.cred.valid -and -not $NonInteractive) {
  $shopsRes = node (Join-Path $agentDir "setup-agent.js") --list-shops | ConvertFrom-Json
  if ($shopsRes.ok -and $shopsRes.shops.Count -gt 0) {
    $verifiedShops = @($shopsRes.shops | Where-Object { $_.verifiedOwner -eq $true })
    $displayList = if ($verifiedShops.Count -gt 0) { $verifiedShops } else { @($shopsRes.shops) }
    if ($displayList.Count -eq 1) {
      $chosenId = [string]$displayList[0].id
      Set-EnvValue -FilePath $envPath -Key "SHOP_ID" -Value $chosenId
      Write-Host "[FastPrint] Configured SHOP_ID for '$($displayList[0].shop_name)'" -ForegroundColor Green
    } else {
      Write-Host "`nAvailable Verified FastPrint Owner Shops:" -ForegroundColor Cyan
      for ($i = 0; $i -lt $displayList.Count; $i++) {
        $sh = $displayList[$i]
        Write-Host ("  [{0}] {1} ({2}) - ID: {3}" -f ($i + 1), $sh.shop_name, $sh.owner_email, $sh.id)
      }
      $pick = (Read-Host "Enter shop number(s) separated by comma (e.g. 1 or 1,2,3,4, or A for all verified owner shops above)").Trim()
      $selectedIds = @()
      if ($pick -match '^[Aa]$') {
        $selectedIds = @($displayList | ForEach-Object { [string]$_.id })
      } else {
        foreach ($tok in ($pick -split '[\s,;]+')) {
          $idx = 0
          if ([int]::TryParse($tok, [ref]$idx) -and $idx -ge 1 -and $idx -le $displayList.Count) {
            $sid = [string]$displayList[$idx - 1].id
            if ($selectedIds -notcontains $sid) { $selectedIds += $sid }
          }
        }
      }
      if ($selectedIds.Count -eq 1) {
        Set-EnvValue -FilePath $envPath -Key "SHOP_ID" -Value $selectedIds[0]
        Write-Host "[FastPrint] Configured SHOP_ID for 1 shop." -ForegroundColor Green
      } elseif ($selectedIds.Count -gt 1) {
        Set-EnvValue -FilePath $envPath -Key "SHOP_IDS" -Value ($selectedIds -join ",")
        Write-Host ("[FastPrint] Configured SHOP_IDS for {0} shops." -f $selectedIds.Count) -ForegroundColor Green
      }
    }
  }
}

$checkJson = node (Join-Path $agentDir "setup-agent.js") | ConvertFrom-Json
if (-not $checkJson.supabaseServiceRoleConfigured -and -not $NonInteractive) {
  $keyVal = Show-SecretPrompt `
    -Title "FastPrint Supabase Storage Setup" `
    -PromptText "Paste your Supabase service_role secret key for project loxtnccfwlwmfjujrhiq`n(Supabase Dashboard -> Project Settings -> API -> service_role).`nStored locally in print-agent\.env only; hidden input."
  if ($keyVal) {
    Set-EnvValue -FilePath $envPath -Key "SUPABASE_SERVICE_ROLE_KEY" -Value $keyVal
    Write-Host "[FastPrint] Saved SUPABASE_SERVICE_ROLE_KEY to print-agent\.env" -ForegroundColor Green
  }
}

$valOutput = node (Join-Path $agentDir "setup-agent.js") --validate-all
$valExit = $LASTEXITCODE
$valObj = $valOutput | ConvertFrom-Json

Write-Host "`n=== FastPrint Print Agent Configuration Check ===" -ForegroundColor Cyan
Write-Host ("  ready                          : {0}" -f $valObj.ready)
Write-Host ("  print-agent\.env present       : {0}" -f $valObj.checks.envFile)
Write-Host ("  Firebase service account valid : {0}" -f $valObj.checks.serviceAccount)
Write-Host ("  Firebase key active (IAM/OAuth): {0}" -f $valObj.checks.serviceAccountActive)
Write-Host ("  Firebase connection OK         : {0}" -f $valObj.checks.firebaseConnection)
Write-Host ("  SHOP_ID / SHOP_IDS configured    : {0} ({1} shop(s))" -f $valObj.checks.shopIdConfigured, $valObj.checks.shopIdsCount)
Write-Host ("  Firestore shop docs accessible : {0}" -f $valObj.checks.shopDocFound)
if ($valObj.checks.validatedShops.Count -gt 0) {
  foreach ($vs in $valObj.checks.validatedShops) {
    Write-Host ("    - {0} [{1}] (printer: {2})" -f $vs.shop_name, $vs.id, $(if ($vs.printer) { $vs.printer } else { "not set" })) -ForegroundColor Gray
  }
}
Write-Host ("  Supabase service key present   : {0}" -f $valObj.checks.supabaseKeyConfigured)
Write-Host ("  Supabase Storage accessible    : {0}" -f $valObj.checks.supabaseConnection)
Write-Host ("  PDF output folder writable     : {0} ({1})" -f $valObj.checks.pdfDirWritable, $valObj.status.pdfOutputDir)
Write-Host ("  Physical printers detected     : {0}" -f $valObj.status.physicalPrinters.Count)
Write-Host ("  Virtual printers detected      : {0}" -f $valObj.status.virtualPrinters.Count)

if ($valObj.checks.errors.Count -gt 0) {
  Write-Host "`nAction still needed:" -ForegroundColor Yellow
  foreach ($err in $valObj.checks.errors) {
    Write-Host "  - $err" -ForegroundColor Red
  }
}

exit $valExit
