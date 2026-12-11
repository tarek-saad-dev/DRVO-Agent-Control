# Scheduled, quiet, pinned signer entrypoint. No network source updates.
param(
  [Parameter(Mandatory=$true)][string]$Revision,
  [Parameter(Mandatory=$true)][string]$Node,
  [Parameter(Mandatory=$true)][string]$Gh,
  [Parameter(Mandatory=$true)][string]$Git,
  [Parameter(Mandatory=$true)][string]$Key,
  [Parameter(Mandatory=$true)][string]$Status
)
$ErrorActionPreference = 'Stop'
try {
  $root = Split-Path -Parent $PSScriptRoot
  $head = & $Git -C $root rev-parse HEAD
  if ($LASTEXITCODE -ne 0 -or $head -cne $Revision) { throw 'Signer revision changed.' }
  $dirty = & $Git -C $root status --porcelain --untracked-files=all
  if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Signer worktree changed.' }
  $env:Path = (Split-Path -Parent $Gh) + ';' + (Split-Path -Parent $Node) + ';' + $env:Path
  & $Node (Join-Path $PSScriptRoot 'owner-release-publisher.mjs') publish $Key $Status
  exit $LASTEXITCODE
} catch {
  # Never log exception contents, paths or credentials. One fixed status file only.
  $record = @{state='blocked';reason='Pinned signer startup check failed.';checkedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($Status, $record, [Text.UTF8Encoding]::new($false))
  exit 1
}
