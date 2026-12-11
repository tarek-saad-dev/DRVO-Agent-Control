# Publish only an explicitly selected, tested source commit using a fixed trusted publisher.
# No branch protection change, no scheduled task, no database or Chrome access.
param(
  [string]$Commit,
  [string]$Repo = "$env:USERPROFILE\source\repos\DRVO-Agent-Control",
  [string]$Key = "$env:LOCALAPPDATA\DRVO\release-signing\publisher-private.pem",
  [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'
$pin = '7836d94af545245a24f478429d023c37a573f6bd'
if (!$Commit) {
  Write-Host 'Paste the exact release commit supplied after successful GitHub build and tests.'
  $Commit = Read-Host 'Release commit (40 characters)'
}
$Commit = $Commit.Trim()
if ($Commit -cnotmatch '^[0-9a-f]{40}$') { throw 'An exact lowercase 40-character commit SHA is required.' }
if (!(Test-Path -LiteralPath $Repo -PathType Container)) { throw 'DRVO repository not found.' }
if (!$CheckOnly -and !(Test-Path -LiteralPath $Key -PathType Leaf)) { throw 'Existing signing key not found.' }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$git = (Get-Command git.exe -ErrorAction Stop).Source
$null = Get-Command gh.exe -ErrorAction Stop
# Only fetch if the already-reviewed publisher object is absent locally.
& $git -C $Repo cat-file -e "$pin^{commit}" 2>$null
if ($LASTEXITCODE -ne 0) {
  & $git -C $Repo fetch origin main
  if ($LASTEXITCODE -ne 0) { throw 'Fetch failed.' }
}
$work = Join-Path ([IO.Path]::GetTempPath()) ('DRVO-Publisher-' + [guid]::NewGuid().ToString('N'))
$created = $false
try {
  & $git -C $Repo worktree add --detach $work $pin
  if ($LASTEXITCODE -ne 0) { throw 'Trusted publisher checkout failed.' }
  $created = $true
  $head = & $git -C $work rev-parse HEAD
  if ($LASTEXITCODE -ne 0 -or $head -cne $pin) { throw 'Unexpected publisher checkout.' }
  $dirty = & $git -C $work status --porcelain --untracked-files=all
  if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Publisher checkout is not clean.' }
  $entry = Join-Path $work 'tools\publish-unified-release.mjs'
  & $node $entry check --commit $Commit
  if ($LASTEXITCODE -ne 0) { throw 'Preflight failed. Nothing published.' }
  if (!$CheckOnly) {
    & $node $entry publish --commit $Commit ([IO.Path]::GetFullPath($Key))
    if ($LASTEXITCODE -ne 0) { throw 'Publication failed or outcome uncertain. Inspect the release before trying again.' }
  }
} finally {
  if ($created) {
    & $git -C $Repo worktree remove $work
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Inspect failed publisher worktree; no forced removal performed.' }
  }
}
