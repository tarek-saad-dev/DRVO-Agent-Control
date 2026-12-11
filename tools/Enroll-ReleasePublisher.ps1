# One-time enrollment on the existing trusted Windows signing host.
# This does not upload keys, start Chrome, install updates or modify SQL.
param(
  [string]$Repo = "$env:USERPROFILE\source\repos\DRVO-Agent-Control",
  [string]$Key = "$env:LOCALAPPDATA\DRVO\release-signing\publisher-private.pem"
)
$ErrorActionPreference = 'Stop'
# Explicitly pinned publisher revision, already reviewed and used to publish v0.4.5.
$pin = '7836d94af545245a24f478429d023c37a573f6bd'
$remote = 'tarek-saad-dev/DRVO-Agent-Control'
$name = 'DRVO Unified Release Publisher'
$signer = Join-Path $env:LOCALAPPDATA 'DRVO\release-signing\trusted-publisher'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$gh = (Get-Command gh.exe -ErrorAction Stop).Source
if (!(Test-Path -LiteralPath $Key -PathType Leaf)) { throw 'Existing publisher key not found.' }
if (Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue) {
  throw 'Publisher task already exists; inspect it before changing enrollment.'
}
# Refuse enrollment before provisioning any persistent directory if the policy is absent.
$main = & $gh api "repos/$remote/branches/main"
if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect main.' }
if (!(($main | ConvertFrom-Json).protected)) { throw 'Protected main is required for unattended publication.' }
$raw = & $gh api "repos/$remote/branches/main/protection"
if ($LASTEXITCODE -ne 0) { throw 'Cannot verify effective branch protection.' }
$p = $raw | ConvertFrom-Json
$contexts = @($p.required_status_checks.contexts) + @($p.required_status_checks.checks | ForEach-Object { $_.context })
if ($p.enforce_admins.enabled -ne $true -or
    $p.required_pull_request_reviews.required_approving_review_count -lt 1 -or
    $p.required_pull_request_reviews.dismiss_stale_reviews -ne $true -or
    $p.required_status_checks.strict -ne $true -or
    $p.allow_force_pushes.enabled -ne $false -or $p.allow_deletions.enabled -ne $false -or
    $contexts -notcontains 'extension' -or $contexts -notcontains 'windows-node') {
  throw 'Required reviews, checks, or branch protection are incomplete.'
}
$bypass = $p.required_pull_request_reviews.bypass_pull_request_allowances
if (@($bypass.users | Where-Object { $_ }).Count -or @($bypass.teams | Where-Object { $_ }).Count -or @($bypass.apps | Where-Object { $_ }).Count) {
  throw 'Review bypass is not allowed for unattended publishing.'
}
& git -C $Repo fetch origin main
if ($LASTEXITCODE -ne 0) { throw 'Fetch failed.' }
& git -C $Repo merge-base --is-ancestor $pin origin/main
if ($LASTEXITCODE -ne 0) { throw 'Pinned publisher is not in main history.' }
$created = $false
$registered = $false
try {
  if (!(Test-Path -LiteralPath $signer)) {
    & git -C $Repo worktree add --detach $signer $pin
    if ($LASTEXITCODE -ne 0) { throw 'Pinned publisher checkout failed.' }
    $created = $true
  }
  $head = & git -C $signer rev-parse HEAD
  if ($LASTEXITCODE -ne 0 -or $head -ne $pin) { throw 'Signer checkout revision differs from the approved pin.' }
  $changes = & git -C $signer status --porcelain --untracked-files=all
  if ($LASTEXITCODE -ne 0 -or $changes) { throw 'Signer checkout must be clean.' }
  $entry = Join-Path $signer 'tools\publish-unified-release.mjs'
  # Verify eligibility without reading the private key or publishing.
  & $node $entry check --auto
  if ($LASTEXITCODE -ne 0) { throw 'Publisher preflight failed; no scheduled task enrolled.' }
  # Same current user, limited run level, no passwords or raw key material in task configuration.
  if ($entry.Contains('"') -or $Key.Contains('"')) { throw 'Invalid local path.' }
  $args = '"' + $entry + '" publish --auto "' + [IO.Path]::GetFullPath($Key) + '"'
  $action = New-ScheduledTaskAction -Execute $node -Argument $args -WorkingDirectory $signer
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 3)
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Pinned DRVO signed-release publisher; protected main only; no overlapping runs.' | Out-Null
  $registered = $true
  Get-ScheduledTask -TaskName $name -TaskPath '\' | Select-Object TaskName, State
  Write-Host 'Enrolled. Publisher runs while this signing host is online and the user is logged in.'
} finally {
  if ($created -and !$registered) {
    & git -C $Repo worktree remove $signer
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Inspect the temporary failed enrollment checkout; no forced removal performed.' }
  }
}
