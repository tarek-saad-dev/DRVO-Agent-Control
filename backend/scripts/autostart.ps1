# Install / remove / show the per-user autostart of the DRVO local backend (Windows Startup folder; no admin, no service).
param([ValidateSet('install','remove','status')][string]$Action = 'install')
$startup = [Environment]::GetFolderPath('Startup')
$file = Join-Path $startup 'DRVO-Backend-Autostart.cmd'
$start = Join-Path $PSScriptRoot 'start.ps1'
switch ($Action) {
  'install' {
    $body = "@echo off`r`nrem DRVO local backend autostart (remove with scripts\autostart.ps1 -Action remove)`r`npowershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$start`"`r`n"
    [System.IO.File]::WriteAllText($file, $body, (New-Object System.Text.ASCIIEncoding))
    "autostart: installed ($file)"
  }
  'remove' { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force; 'autostart: removed' } else { 'autostart: not installed' } }
  'status' { if (Test-Path -LiteralPath $file) { "autostart: installed ($file)" } else { 'autostart: not installed' } }
}
