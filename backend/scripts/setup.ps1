# DRVO local backend - setup and start (Windows PowerShell 5.1+).
# 1. finds Node.js, the local SQL Server instance and an ODBC driver
# 2. writes %LOCALAPPDATA%\DRVO\backend.json (Windows authentication, no passwords)
# 3. creates DRVO_AgentControl and applies migrations
# 4. runs the self-test (throw-away rows, removed afterwards)
# 5. starts the backend on http://127.0.0.1:47321 (if not already running)
# Results: backend\setup-result.txt and backend\selftest-result.json
$ErrorActionPreference = 'Continue'
$backend = Split-Path -Parent $PSScriptRoot
$out = Join-Path $backend 'setup-result.txt'
$lines = New-Object System.Collections.Generic.List[string]
function Say($s) { $lines.Add($s); Write-Host $s }
function Finish($code) { $lines | Set-Content -LiteralPath $out -Encoding UTF8; Write-Host ''; Write-Host "Saved: $out"; Start-Sleep -Seconds 4; exit $code }
Say ("DRVO backend setup " + (Get-Date -Format s))

$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) { Say 'FAIL: Node.js was not found on PATH.'; Finish 1 }
Say ("node: " + $node.Source + " " + (& node -v))

# SQL Server instances on this machine
$instances = @()
try {
  $key = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Microsoft SQL Server\Instance Names\SQL' -ErrorAction Stop
  $instances = $key.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object { $_.Name }
} catch {}
Say ("instances: " + ($instances -join ', '))
if (-not $instances) { Say 'FAIL: no SQL Server instance found.'; Finish 1 }
$inst = if ($instances -contains 'MSSQLSERVER') { 'MSSQLSERVER' } elseif ($instances -contains 'SQLEXPRESS') { 'SQLEXPRESS' } else { $instances[0] }
$svcName = if ($inst -eq 'MSSQLSERVER') { 'MSSQLSERVER' } else { 'MSSQL$' + $inst }
$svc = Get-Service -Name $svcName -ErrorAction SilentlyContinue
Say ("service " + $svcName + ": " + $(if ($svc) { $svc.Status } else { 'not found' }))
if ($svc -and $svc.Status -ne 'Running') { Say 'FAIL: the SQL Server service is not running. Start it in SQL Server Configuration Manager, then run setup again.'; Finish 1 }
$server = if ($inst -eq 'MSSQLSERVER') { 'localhost' } else { 'localhost\' + $inst }

# ODBC driver: newest "ODBC Driver NN for SQL Server", else the built-in "SQL Server" driver
$drivers = @()
try { $drivers = Get-OdbcDriver -Platform '64-bit' | ForEach-Object { $_.Name } } catch {}
$odbc = $drivers | Where-Object { $_ -match '^ODBC Driver (\d+) for SQL Server$' } | Sort-Object { [int]([regex]::Match($_, '\d+').Value) } -Descending | Select-Object -First 1
if (-not $odbc) { $odbc = if ($drivers -contains 'SQL Server') { 'SQL Server' } else { $null } }
Say ("odbc driver: " + $odbc)
if (-not $odbc) { Say 'FAIL: no SQL Server ODBC driver found.'; Finish 1 }

$dataDir = Join-Path $env:LOCALAPPDATA 'DRVO'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$cfgFile = Join-Path $dataDir 'backend.json'
$cfg = [ordered]@{ server = $server; driver = $odbc; database = 'DRVO_AgentControl'; port = 47321; extensionId = 'eonbilgoipcmbfneflamndjcbifckpmc' }
if (Test-Path -LiteralPath $cfgFile) {
  try { $old = Get-Content -Raw -LiteralPath $cfgFile | ConvertFrom-Json; foreach ($k in @('database', 'port')) { if ($old.$k) { $cfg[$k] = $old.$k } } } catch {}
}
[System.IO.File]::WriteAllText($cfgFile, ($cfg | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))
Say ("config: " + $cfgFile)

Push-Location $backend
try {
  Say '--- migrate'
  $m = & node dist\migrate.js 2>&1 | Out-String
  Say $m.Trim()
  if ($LASTEXITCODE -ne 0) { Say 'FAIL: migration'; Finish 1 }
  Say '--- selftest'
  $t = & node dist\selftest.js (Join-Path $backend 'selftest-result.json') 2>&1 | Out-String
  $summary = ($t -split "`n" | Where-Object { $_ -match '"(passed|failed)"' }) -join ' '
  Say ("selftest: " + $summary.Trim())
  if ($LASTEXITCODE -ne 0) { Say 'FAIL: selftest (details in selftest-result.json)'; Finish 1 }
} finally { Pop-Location }

Say '--- start'
& (Join-Path $PSScriptRoot 'start.ps1') | ForEach-Object { Say $_ }
& (Join-Path $PSScriptRoot 'autostart.ps1') -Action install | ForEach-Object { Say $_ }
Say '--- security test'
Push-Location $backend
try {
  Start-Sleep -Seconds 3
  $st = & node dist\securitytest.js (Join-Path $backend 'securitytest-result.json') 2>&1 | Out-String
  $ss = ($st -split "`n" | Where-Object { $_ -match '"(passed|failed)"' }) -join ' '
  Say ("securitytest: " + $ss.Trim())
} finally { Pop-Location }
Say 'DONE'
Finish 0
