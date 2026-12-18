# Per-user Task Scheduler autostart and recovery, with no additional resident process.
param([ValidateSet('install','remove','status')][string]$Action = 'install')
$ErrorActionPreference = 'Stop'
$name = 'DRVO Backend Recovery'
$taskPath = '\'
$startup = [Environment]::GetFolderPath('Startup')
$file = Join-Path $startup 'DRVO-Backend-Autostart.cmd'
$start = Join-Path $PSScriptRoot 'start.ps1'
$watchdog = Join-Path $PSScriptRoot 'watchdog.ps1'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$quiet = Join-Path $root 'tools\Run-OwnerPublisherQuiet.vbs'
$entry = Join-Path $root 'tools\updater-entry.mjs'
$hostExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
$powerShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$nodeExe = (Get-Command node -ErrorAction Stop).Source
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$owner = $identity.Name
# Run the signed release bootstrap with Node. No PowerShell script or execution-policy override is used.
$arguments = '//B //Nologo "' + $quiet + '" "' + $nodeExe + '" "' + $entry + '" recover-backend windows-backend'
$legacyArguments = '//B //Nologo "' + $quiet + '" "' + $powerShellExe + '" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $watchdog + '"'
function Owned($task) {
  if (-not $task) { return $false }
  try {
    $id = $task.Principal.UserId
    if ($id -match '^S-1-') { $sid = $id } else { $sid = ([Security.Principal.NTAccount]$id).Translate([Security.Principal.SecurityIdentifier]).Value }
    return ($sid -eq $identity.User.Value -and @($task.Actions).Count -eq 1 -and
      $task.Actions[0].Execute -eq $hostExe -and $task.Actions[0].Arguments -ceq $arguments)
  } catch { return $false }
}
function LegacyOwned($task) {
  if (-not $task) { return $false }
  try {
    $id = $task.Principal.UserId
    if ($id -match '^S-1-') { $sid = $id } else { $sid = ([Security.Principal.NTAccount]$id).Translate([Security.Principal.SecurityIdentifier]).Value }
    return ($sid -eq $identity.User.Value -and @($task.Actions).Count -eq 1 -and
      $task.Actions[0].Execute -eq $hostExe -and $task.Actions[0].Arguments -ceq $legacyArguments)
  } catch { return $false }
}
function Remove-Legacy {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return }
  $expected = "@echo off`r`nrem DRVO local backend autostart (remove with scripts\autostart.ps1 -Action remove)`r`npowershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$start`"`r`n"
  if ([IO.File]::ReadAllText($file) -ceq $expected) { Remove-Item -LiteralPath $file -Force }
  else { Write-Warning 'Unrecognized legacy startup file preserved; inspect it separately.' }
}
$existing = Get-ScheduledTask -TaskName $name -TaskPath $taskPath -ErrorAction SilentlyContinue
switch ($Action) {
  'install' {
    foreach ($p in @($nodeExe,$entry,$quiet,$hostExe)) {
      if (-not (Test-Path -LiteralPath $p -PathType Leaf) -or $p -match '["%\r\n]') { throw 'Recovery launcher unavailable or invalid.' }
    }
    if ($existing -and -not (Owned $existing) -and -not (LegacyOwned $existing)) { throw 'Unexpected existing recovery task; no changes made.' }
    $action = New-ScheduledTaskAction -Execute $hostExe -Argument $arguments -WorkingDirectory $root
    if (-not $existing) {
      $login = New-ScheduledTaskTrigger -AtLogOn -User $owner
      $repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)
      $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
      $principal = New-ScheduledTaskPrincipal -UserId $owner -LogonType Interactive -RunLevel Limited
      Register-ScheduledTask -TaskName $name -TaskPath $taskPath -Action $action -Trigger @($login,$repeat) -Settings $settings -Principal $principal -Description 'DRVO local backend health and recovery; no publisher access.' | Out-Null
    } else {
      if (-not (Owned $existing)) { Set-ScheduledTask -TaskName $name -TaskPath $taskPath -Action $action | Out-Null }
      if ($existing.State -eq 'Disabled') { Enable-ScheduledTask -TaskName $name -TaskPath $taskPath | Out-Null }
    }
    $verified = Get-ScheduledTask -TaskName $name -TaskPath $taskPath
    if (-not (Owned $verified) -or $verified.State -eq 'Disabled') { throw 'Recovery task not verified; legacy startup preserved.' }
    Start-ScheduledTask -TaskName $name -TaskPath $taskPath
    Remove-Legacy
    'autostart: recovery task registered and enabled'
  }
  'remove' {
    if ($existing) {
      if (-not (Owned $existing) -and -not (LegacyOwned $existing)) { throw 'Unexpected recovery task; no changes made.' }
      Unregister-ScheduledTask -TaskName $name -TaskPath $taskPath -Confirm:$false
    }
    Remove-Legacy
    'autostart: recovery disabled'
  }
  'status' {
    if ($existing -and ((Owned $existing) -or (LegacyOwned $existing))) { "autostart: recovery task $($existing.State)" }
    elseif ($existing) { 'autostart: unrecognized recovery task' }
    elseif (Test-Path -LiteralPath $file) { 'autostart: legacy login only' }
    else { 'autostart: not installed' }
  }
}
