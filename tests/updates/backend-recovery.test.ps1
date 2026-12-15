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
'PASS backend recovery decision and Windows script syntax'
