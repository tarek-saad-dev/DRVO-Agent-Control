# Isolated policy regression. No real Windows task, process, port or SQL changes.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $root 'backend/scripts/watchdog.ps1')
function Assert-Decision($configured,$healthy,$occupied,$maintenance,$expected) {
  $actual = Get-DRVORecoveryState -Configured $configured -Healthy $healthy -Occupied $occupied -Maintenance $maintenance
  if ($actual -cne $expected) { throw "Expected $expected, received $actual" }
}
Assert-Decision $false $false $false $false 'not-configured'
Assert-Decision $true $true $true $false 'healthy'
Assert-Decision $true $false $false $true 'maintenance'
Assert-Decision $true $false $true $false 'port-occupied-unhealthy'
Assert-Decision $true $false $false $false 'start'
foreach ($name in @('start.ps1','autostart.ps1','watchdog.ps1')) {
  $tokens = $null; $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root "backend/scripts/$name"),[ref]$tokens,[ref]$errors)
  if ($errors.Count) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }
}
$autostart = Get-Content -Raw -LiteralPath (Join-Path $root 'backend/scripts/autostart.ps1')
$entryLine = ($autostart -split "`r?`n" | Where-Object { $_ -match '^\$entry\s*=' } | Select-Object -First 1)
$taskArgs = ($autostart -split "`r?`n" | Where-Object { $_ -match '^\$arguments\s*=' } | Select-Object -First 1)
if ($entryLine -notmatch 'updater-entry\.mjs') { throw 'Recovery entry must use updater-entry.mjs.' }
if ($taskArgs -notmatch '\$entry' -or $taskArgs -notmatch 'recover-backend windows-backend') {
  throw 'Recovery task must run the signed updater entry.'
}
if ($taskArgs -match '-ExecutionPolicy|-File\b') {
  throw 'Recovery task must not invoke a PowerShell script or override execution policy.'
}
$watchdog = Get-Content -Raw -LiteralPath (Join-Path $root 'backend/scripts/watchdog.ps1')
if ($watchdog -match "start\.ps1") { throw 'Watchdog must not invoke start.ps1 as a child script.' }
if ($watchdog -notmatch 'updater-entry\.mjs') { throw 'Watchdog must delegate to the signed updater entry.' }
$start = Get-Content -Raw -LiteralPath (Join-Path $root 'backend/scripts/start.ps1')
if ($start -notmatch 'updater-entry\.mjs' -or $start -notmatch 'start-backend') {
  throw 'start.ps1 must delegate to the signed updater entry.'
}
'PASS backend recovery decision, signed entry delegation and Windows script syntax'
