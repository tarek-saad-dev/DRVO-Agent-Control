import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function vpsHealth() {
  const env = await readFile('/etc/drvo/central.env', 'utf8');
  const token = /^DRVO_VIEW_TOKEN=([a-zA-Z0-9_-]+)\s*$/m.exec(env)?.[1];
  const port = Number(/^DRVO_CENTRAL_PORT=(\d+)\s*$/m.exec(env)?.[1] ?? 47421);
  if (!token || port < 1 || port > 65535) throw new Error('VPS health configuration is invalid.');
  const response = await fetch('http://127.0.0.1:' + port + '/v1/device', {
    redirect: 'error', signal: AbortSignal.timeout(4000), headers: { authorization: 'Bearer ' + token },
  });
  if (!response.ok || typeof (await response.json()).online !== 'boolean') throw new Error('VPS service did not pass health verification.');
}

export async function vpsHead(root, exec = run) {
  return (await exec('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
}

export async function vpsSelect(root, commit, { rollback = false, exec = run, health = vpsHealth } = {}) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Approved commit required.');
  const git = (...args) => exec('git', ['-C', root, ...args], { timeout: 20_000 });
  if ((await git('status', '--porcelain')).stdout.trim()) throw new Error('VPS checkout has uncommitted changes.');
  const before = await vpsHead(root, exec);
  const branch = await git('symbolic-ref', '--quiet', '--short', 'HEAD').then((x) => x.stdout.trim()).catch(() => null);
  await health();
  if (before === commit) return before;
  if (!rollback) {
    // Detached is the normal deployed state too. Always use the host's
    // deployment lock, staging checks, allowlist and recovery procedure.
    await exec('/usr/local/sbin/drvo-update', [commit], { timeout: 120_000 });
    if (await vpsHead(root, exec) !== commit) throw new Error('VPS checkout does not match the approved commit.');
    await health();
    return before;
  }
  // Rollback is restricted to a previously verified ancestor.
  await git('merge-base', '--is-ancestor', commit, before);
  await git('checkout', '--detach', commit);
  try {
    await exec('systemctl', ['restart', 'drvo-central.service'], { timeout: 25_000 });
    await health();
    return before;
  } catch {
    if (branch) await git('checkout', branch);
    else await git('checkout', '--detach', before);
    await exec('systemctl', ['restart', 'drvo-central.service'], { timeout: 25_000 });
    await health();
    throw new Error('VPS activation failed; the preceding checkout recovered.');
  }
}
