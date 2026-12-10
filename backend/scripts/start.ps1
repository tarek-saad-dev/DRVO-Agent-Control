# Starts the DRVO backend in the background if it is not already answering on 127.0.0.1:47321.
$backend = Split-Path -Parent $PSScriptRoot
function Healthy { try { $h = Invoke-RestMethod -Uri 'http://127.0.0.1:47321/health' -TimeoutSec 3; return $h } catch { return $null } }
$h = Healthy
if ($h) { "already running: " + $h.database + " schema " + $h.schemaVersion; exit 0 }
$log = Join-Path $env:LOCALAPPDATA 'DRVO\logs'
New-Item -ItemType Directory -Force -Path $log | Out-Null
Start-Process -FilePath 'node' -ArgumentList 'dist\server.js' -WorkingDirectory $backend -WindowStyle Hidden `
  -RedirectStandardOutput (Join-Path $log 'stdout.log') -RedirectStandardError (Join-Path $log 'stderr.log')
for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 750; $h = Healthy; if ($h) { break } }
if ($h) { "running: http://127.0.0.1:47321 " + $h.database + " schema " + $h.schemaVersion }
else { "FAIL: backend did not start. See " + (Join-Path $log 'stderr.log') ; exit 1 }
