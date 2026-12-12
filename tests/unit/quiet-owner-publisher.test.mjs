import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../../tools/Run-OwnerPublisherQuiet.vbs', import.meta.url));
const enrollment = readFileSync(new URL('../../tools/Enroll-OwnerReleasePublisher.ps1', import.meta.url), 'utf8');

test('enrollment uses quiet host and preserves scheduled task working directory', () => {
  assert.match(enrollment, /System32\\wscript\.exe/);
  assert.match(enrollment, /Run-OwnerPublisherQuiet\.vbs/);
  assert.match(enrollment, /-Execute \$hostExe -Argument \$quietArgs -WorkingDirectory \$signer/);
  assert.match(enrollment, /-LogonType Interactive -RunLevel Limited/);
  assert.match(enrollment, /-MultipleInstances IgnoreNew/);
});

test('quiet launcher preserves arguments with spaces and child exit status', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'DRVO quiet test '));
  try {
    const script = join(dir, 'test child.ps1');
    writeFileSync(script, "param([string]$Value)\nif ($Value -ceq 'value with spaces') { exit 37 }\nexit 9\n");
    const host = join(process.env.SystemRoot, 'System32', 'cscript.exe');
    const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const run = spawnSync(host, ['//B', '//Nologo', launcher, ps, '-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, '-Value', 'value with spaces'], { windowsHide: true, timeout: 30000 });
    assert.ifError(run.error);
    assert.equal(run.status, 37);
    const rejected = spawnSync(host, ['//B', '//Nologo', launcher, ps, '%TEMP%'], { windowsHide: true, timeout: 30000 });
    assert.ifError(rejected.error);
    assert.equal(rejected.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
