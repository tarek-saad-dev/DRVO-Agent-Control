# One-time registration, with a reviewed immutable signer revision supplied explicitly.
param(
  [Parameter(Mandatory=$true)][string]$Revision,
  [string]$Repo = "$env:USERPROFILE\source\repos\DRVO-Agent-Control",
  [string]$Key = "$env:LOCALAPPDATA\DRVO\release-signing\publisher-private.pem"
)
$ErrorActionPreference = 'Stop'
if ($Revision -cnotmatch '^[0-9a-f]{40}$') { throw 'Exact reviewed signer revision required.' }
$root = Join-Path $env:LOCALAPPDATA 'DRVO\release-signing'
$signer = Join-Path $root ('owner-publisher-' + $Revision)
$status = Join-Path $root 'owner-publisher-status.json'
$name = 'DRVO Owner Release Publisher'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$gh = (Get-Command gh.exe -ErrorAction Stop).Source
$git = (Get-Command git.exe -ErrorAction Stop).Source
if (!(Test-Path -LiteralPath $Key -PathType Leaf)) { throw 'Existing signing key not found.' }
if ((Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue) -or
    (Get-ScheduledTask -TaskName 'DRVO Unified Release Publisher' -TaskPath '\' -ErrorAction SilentlyContinue)) { throw 'Existing publisher task found; inspect it before enrollment.' }
& $git -C $Repo fetch origin main
if ($LASTEXITCODE -ne 0) { throw 'Fetch failed.' }
& $git -C $Repo merge-base --is-ancestor $Revision origin/main
if ($LASTEXITCODE -ne 0) { throw 'Reviewed signer revision is not in main.' }
$created = $false
$registered = $false
try {
  if (!(Test-Path -LiteralPath $signer)) {
    & $git -C $Repo worktree add --detach $signer $Revision
    if ($LASTEXITCODE -ne 0) { throw 'Signer checkout failed.' }
    $created = $true
  }
  $head = & $git -C $signer rev-parse HEAD
  if ($LASTEXITCODE -ne 0 -or $head -cne $Revision) { throw 'Wrong signer revision.' }
  $dirty = & $git -C $signer status --porcelain --untracked-files=all
  if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Signer checkout is not clean.' }
  $entry = Join-Path $signer 'tools\owner-release-publisher.mjs'
  & $node $entry check
  if ($LASTEXITCODE -ne 0) { throw 'Read-only preflight failed.' }
  # Existing local GitHub CLI authentication is reused. No passwords, raw key contents or admin rights.
  $paths = @($entry, $Key, $status)
  if ($paths.Where({ $_.Contains('"') }).Count) { throw 'Invalid path.' }
  $runner = Join-Path $signer 'tools\Run-OwnerReleasePublisher.ps1'
  $paths = @($runner, $signer, $node, $gh, $git, $Key, $status)
  if ($paths.Where({ $_.Contains('"') }).Count) { throw 'Invalid path.' }
  $args = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $runner + '" -Revision ' + $Revision + ' -Node "' + $node + '" -Gh "' + $gh + '" -Git "' + $git + '" -Key "' + [IO.Path]::GetFullPath($Key) + '" -Status "' + $status + '"'
  # PowerShell's Hidden style alone can still flash a console in an interactive session.
  $hostExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
  $powerShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $quiet = Join-Path $signer 'tools\Run-OwnerPublisherQuiet.vbs'
  if (!(Test-Path -LiteralPath $hostExe -PathType Leaf) -or !(Test-Path -LiteralPath $quiet -PathType Leaf)) { throw 'Quiet publisher launcher unavailable.' }
  if (@($quiet, $powerShellExe, $args).Where({ $_.Contains('%') }).Count) { throw 'Invalid quiet launcher path.' }
  $quietArgs = '//B //Nologo "' + $quiet + '" "' + $powerShellExe + '" ' + $args
  $action = New-ScheduledTaskAction -Execute $hostExe -Argument $quietArgs -WorkingDirectory $signer
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Pinned owner-receipt publisher. No unattended signing from branch contents.' | Out-Null
  $registered = $true
  Start-ScheduledTask -TaskName $name -TaskPath '\'
  Get-ScheduledTask -TaskName $name -TaskPath '\' | Select-Object TaskName, State
  Write-Host 'DRVO OWNER PUBLISHER ENROLLED'
  Write-Host "Status file: $status"
} finally {
  if ($created -and !$registered) {
    & $git -C $Repo worktree remove $signer
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Inspect failed enrollment worktree; no forced removal.' }
  }
}
