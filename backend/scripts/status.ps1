$cfg = Get-Content -Raw (Join-Path $env:LOCALAPPDATA 'DRVO\backend.json') | ConvertFrom-Json
try { $h = Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/health" -f $cfg.port) -TimeoutSec 4; "backend: running"; $h | ConvertTo-Json -Compress } catch { "backend: NOT running" }
& (Join-Path $PSScriptRoot 'autostart.ps1') -Action status
$m = Get-Content -Raw (Join-Path $PSScriptRoot '..\..\manifest.json') -ErrorAction SilentlyContinue
if ($m) { "extension source version: " + ($m | ConvertFrom-Json).version }
