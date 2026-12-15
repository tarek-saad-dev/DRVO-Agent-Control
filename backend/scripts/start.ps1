# Starts the DRVO backend, using the signed updater's selected runtime when present.
param([switch]$Recovery)
$ErrorActionPreference = 'Stop'
$backend = Split-Path -Parent $PSScriptRoot
$repoRoot = if ($env:DRVO_SOURCE_ROOT) { $env:DRVO_SOURCE_ROOT } else { Split-Path -Parent $backend }
$backend = Join-Path $repoRoot 'backend'
$data = if ($env:DRVO_DATA_DIR) { $env:DRVO_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'DRVO' }
$configFile = Join-Path $data 'backend.json'
$port = if (Test-Path -LiteralPath $configFile) { (Get-Content -Raw -LiteralPath $configFile | ConvertFrom-Json).port } else { 47321 }
if (-not $port) { $port = 47321 }
if ([int]$port -lt 1 -or [int]$port -gt 65535) { throw 'Invalid backend port.' }
function Healthy {
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3
    if ($health.ok -eq $true -and $health.version -and $health.schemaVersion) { return $health }
  } catch {}
  return $null
}
# Serialize existing manual startup, logon and scheduled recovery for this port.
# A failed health check alone must never cause a second server or a process kill.
$mutex = New-Object System.Threading.Mutex($false, "Local\DRVO-Backend-Start-$port")
$locked = $false
try {
  try { $locked = $mutex.WaitOne(0) }
  catch [System.Threading.AbandonedMutexException] { $locked = $true }
  if (-not $locked) { 'Backend startup already in progress.'; return }
  $h = Healthy
  if ($h) { "Already running: DRVO $($h.version), schema $($h.schemaVersion)."; return }
  $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
  if (@($listeners | Where-Object { $_.Port -eq [int]$port }).Count -gt 0) {
    throw 'Backend port is occupied but health is unavailable; no process was stopped.'
  }


$env:DRVO_SOURCE_ROOT = $repoRoot
Remove-Item Env:DRVO_MANAGED_SCHEMA, Env:DRVO_RUNTIME_COMMIT -ErrorAction SilentlyContinue
$cache = if ($env:DRVO_UPDATE_CACHE) { $env:DRVO_UPDATE_CACHE } else { Join-Path $data 'updates' }
if ($Recovery -and (Test-Path -LiteralPath (Join-Path $cache 'update.lock'))) { throw 'Update lock present; recovery deferred.' }
$selection = Join-Path $cache 'current.json'
if (Test-Path -LiteralPath $selection) {
  $runtime = (Get-Content -Raw -LiteralPath $selection | ConvertFrom-Json).current.'windows-backend'
  if ($runtime) {
    if ($runtime.sha256 -notmatch '^[0-9a-f]{64}$' -or $runtime.commit -notmatch '^[0-9a-f]{40}$' -or [int]$runtime.schema -lt 1) {
      throw 'Invalid managed backend selection.'
    }
    $backend = Join-Path $cache "packages/windows-backend/$($runtime.sha256)"
    if (-not (Test-Path -LiteralPath (Join-Path $backend 'dist/server.js'))) { throw 'Selected backend runtime is missing.' }
    $env:DRVO_MANAGED_SCHEMA = [string]$runtime.schema
    $env:DRVO_RUNTIME_COMMIT = $runtime.commit
  }
}
$log = Join-Path $data 'logs'
New-Item -ItemType Directory -Force -Path $log | Out-Null
$process = Start-Process -FilePath 'node' -ArgumentList 'dist\server.js' -WorkingDirectory $backend -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $log 'stdout.log') -RedirectStandardError (Join-Path $log 'stderr.log')
for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 750; $h = Healthy; if ($h) { break } }
if (-not $h -or ($runtime -and $h.runtimeCommit -ne $runtime.commit)) {
  if (-not $process.HasExited) { Stop-Process -InputObject $process }
  if ($runtime -and -not $Recovery -and -not $env:DRVO_ROLLBACK_IN_PROGRESS) {
    $updater = if ($env:DRVO_UPDATER_ENTRY) { $env:DRVO_UPDATER_ENTRY } else { Join-Path $repoRoot 'tools/update-center.mjs' }
    node $updater rollback windows-backend
    if ($LASTEXITCODE -eq 0) {
      $env:DRVO_ROLLBACK_IN_PROGRESS = '1'
      try { & $PSCommandPath; return }
      finally { Remove-Item Env:DRVO_ROLLBACK_IN_PROGRESS -ErrorAction SilentlyContinue }
    }
  }
  if ($Recovery) { throw 'Backend recovery failed; selected runtime retained for diagnosis.' }
  throw 'Backend did not reach the selected runtime, and automatic rollback did not recover it.'
}
"Running: http://127.0.0.1:$port, DRVO $($h.version), schema $($h.schemaVersion)."

} finally {
  if ($locked) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
