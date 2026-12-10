# DRVO launcher: 1) start backend if down  2) print readiness (backend / database / extension / pairing / team)  3) open the Execution Center.
param([switch]$NoBrowser, [switch]$Check)
$ErrorActionPreference = 'Continue'
$backend = Split-Path -Parent $PSScriptRoot
$base = 'http://127.0.0.1:47321'
function Healthy { try { return Invoke-RestMethod -Uri "$base/health" -TimeoutSec 3 } catch { return $null } }
$h = Healthy
if (-not $h) {
  Write-Host 'Backend is not running - starting it...'
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start.ps1') | Out-Host
  $h = Healthy
}
if (-not $h) { Write-Host 'FAIL: backend did not start. If this is a new machine run Setup-DRVO-Backend.cmd first.' -ForegroundColor Red; exit 1 }
Write-Host ("Backend OK - " + $h.database + " schema " + $h.schemaVersion + " v" + $h.version) -ForegroundColor Green
try {
  $tok = (Get-Content (Join-Path $env:LOCALAPPDATA 'DRVO\api-tokens.json') -Raw | ConvertFrom-Json).ui
  $s = Invoke-RestMethod -Uri "$base/setup" -Headers @{ 'X-DRVO-Token' = $tok } -TimeoutSec 10
  foreach ($x in $s.steps) {
    $mark = switch ($x.status) { 'ok' { '[ OK ]' } 'warn' { '[WARN]' } 'bad' { '[FAIL]' } default { '[TODO]' } }
    $col = switch ($x.status) { 'ok' { 'Green' } 'bad' { 'Red' } default { 'Yellow' } }
    Write-Host ("$mark " + $x.label + ' : ' + $x.detail) -ForegroundColor $col
  }
} catch { Write-Host ('Readiness check failed: ' + $_.Exception.Message) -ForegroundColor Yellow }
if (-not $NoBrowser -and -not $Check) { Start-Process "$base/#/execution" }
