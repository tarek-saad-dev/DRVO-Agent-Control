# Per-user, one-shot local recovery. Task Scheduler owns the cadence; no daemon.
$ErrorActionPreference = 'Stop'
function Get-DRVORecoveryState {
  param([bool]$Configured,[bool]$Healthy,[bool]$Occupied,[bool]$Maintenance)
  if (-not $Configured) { return 'not-configured' }
  if ($Healthy) { return 'healthy' }
  if ($Maintenance) { return 'maintenance' }
  if ($Occupied) { return 'port-occupied-unhealthy' }
  return 'start'
}
function Invoke-DRVORecovery {
  $data = if ($env:DRVO_DATA_DIR) { $env:DRVO_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'DRVO' }
  $config = Join-Path $data 'backend.json'
  if (-not (Test-Path -LiteralPath $config -PathType Leaf)) { return }
  $status = Join-Path $data 'backend-watchdog.json'
  function Save-State([string]$state) {
    $tmp = $status + '.tmp'
    $record = @{state=$state;checkedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($tmp,$record,[Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $tmp -Destination $status -Force
  }
  try {
    $cfg = Get-Content -Raw -LiteralPath $config | ConvertFrom-Json
    $port = [int]$cfg.port
    if ($port -lt 1 -or $port -gt 65535 -or -not $cfg.database -or -not $cfg.server) {
      Save-State 'invalid-config'; return
    }
    function Get-Health {
      try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3
        return ($h.ok -eq $true -and [bool]$h.version -and [bool]$h.schemaVersion)
      } catch { return $false }
    }
    $healthy = Get-Health
    $cache = if ($env:DRVO_UPDATE_CACHE) { $env:DRVO_UPDATE_CACHE } else { Join-Path $data 'updates' }
    $occupied = $false
    if (-not $healthy) {
      $occupied = @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq $port }).Count -gt 0
    }
    $state = Get-DRVORecoveryState -Configured $true -Healthy $healthy -Occupied $occupied -Maintenance (Test-Path -LiteralPath (Join-Path $cache 'update.lock'))
    if ($state -ne 'start') { Save-State $state; return }
    # Startup already has its own lock and rechecks health and port ownership.
    # Recovery never changes the signed runtime selection or kills an existing server.
    $root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $entry = Join-Path $root 'tools\updater-entry.mjs'
    $node = (Get-Command node -ErrorAction Stop).Source
    $env:DRVO_SOURCE_ROOT = $root
    & $node $entry recover-backend windows-backend | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'DRVO backend recovery failed. Inspect the existing local backend logs.' }
    if (Get-Health) { Save-State 'recovered' } else { Save-State 'start-deferred-or-failed' }
  } catch {
    Save-State 'start-failed'
    throw 'DRVO backend recovery failed. Inspect the existing local backend logs.'
  }
}
if ($MyInvocation.InvocationName -ne '.') { Invoke-DRVORecovery }
