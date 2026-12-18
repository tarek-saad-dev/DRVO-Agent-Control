# Starts the DRVO backend through the signed release bootstrap.
param([switch]$Recovery)
$ErrorActionPreference = 'Stop'
$backend = Split-Path -Parent $PSScriptRoot
$repoRoot = if ($env:DRVO_SOURCE_ROOT) { $env:DRVO_SOURCE_ROOT } else { Split-Path -Parent $backend }
$entry = Join-Path $repoRoot 'tools\updater-entry.mjs'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Signed updater entry is missing.' }
$node = (Get-Command node -ErrorAction Stop).Source
$env:DRVO_SOURCE_ROOT = $repoRoot
$arguments = @($entry, 'start-backend', 'windows-backend')
if ($Recovery) { $arguments += '--recovery' }
$out = & $node @arguments
if ($LASTEXITCODE -ne 0) {
  if ($Recovery) { throw 'Backend recovery failed; selected runtime retained for diagnosis.' }
  throw 'Backend did not start. See the local backend logs.'
}
try {
  $result = ($out -join "`n") | ConvertFrom-Json
  if ($result.state -eq 'started') {
    "Running: http://127.0.0.1:$($result.port), DRVO $($result.health.version), schema $($result.health.schemaVersion)."
  } elseif ($result.state -eq 'already-running') {
    "Already running: DRVO $($result.health.version), schema $($result.health.schemaVersion)."
  } elseif ($result.state -eq 'starting') {
    'Backend startup already in progress.'
  } else {
    $out
  }
} catch { $out }
