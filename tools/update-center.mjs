import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Deployer } from './deploy.mjs';
import { recoverBackend, startBackend } from './backend-recovery.mjs';
import { vpsHead, vpsSelect } from './vps-runtime.mjs';
import { CATALOG_ASSET, COMPONENTS, COMMIT, downloadAsset, latestApproved, stageComponent, verifyCatalog } from './update-release.mjs';

const RUNTIMES = ['windows-backend', 'windows-bridge', 'workspace'];
const SAFE_AUTOMATIC = ['windows-backend', 'windows-bridge', 'workspace'];
const empty = () => ({ current: {}, previous: {} });
const hashPattern = /^[0-9a-f]{64}$/;
const LOCK_STALE_MS = 15 * 60_000;
const LOCK_BUSY = 'An update is in progress or needs recovery.';
const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// A lock names its owner process. A lock is abandoned only when its owner is gone or it is
// older than the longest possible updater run; an active lock is never removed.
export async function acquireUpdateLock(lockName) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await open(lockName, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      return handle;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    let raw = '', mtimeMs = 0;
    try {
      raw = await readFile(lockName, 'utf8');
      mtimeMs = (await stat(lockName)).mtimeMs;
    } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    let lock = null;
    try { lock = JSON.parse(raw); } catch { /* legacy or partial lock: age decides */ }
    const owner = Number.isInteger(lock?.pid) && lock.pid > 0 ? lock.pid : null;
    const at = Date.parse(lock?.at ?? '');
    const age = Date.now() - (Number.isFinite(at) ? at : mtimeMs);
    const abandoned = age >= LOCK_STALE_MS || (owner !== null && !processAlive(owner));
    if (!abandoned) throw new Error(LOCK_BUSY);
    // Only the abandoned lock is moved aside, so one recovering process wins the new lock.
    const aside = lockName + '.abandoned-' + process.pid + '-' + Date.now();
    try { await rename(lockName, aside); await rm(aside, { force: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new Error(LOCK_BUSY);
}

export { recoverBackend, startBackend };

export function updatePaths(root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')) {
  const data = process.env.DRVO_DATA_DIR || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'DRVO'));
  const vps = process.env.DRVO_UPDATE_HOST === 'vps';
  return {
    root, host: vps ? 'vps' : 'windows',
    cache: process.env.DRVO_UPDATE_CACHE || (data && path.join(data, 'updates')),
    key: process.env.DRVO_UPDATE_PUBLIC_KEY || (data && path.join(data, 'release-signing', 'publisher-public.pem')),
    localPort: Number(process.env.DRVO_LOCAL_PORT || 47321),
  };
}

async function readState(cache) {
  try { return JSON.parse(await readFile(path.join(cache, 'current.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return empty(); throw error; }
}

async function writeState(cache, state) {
  const tmp = path.join(cache, 'current.json.tmp');
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, path.join(cache, 'current.json'));
}

async function readHealth(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(2500), redirect: 'error' });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

function eligibility(host, component) {
  return host === 'vps' ? component === 'vps-backend' : component !== 'vps-backend';
}

const backendActive = (catalog, health) =>
  health?.version === catalog.components['windows-backend'].version && health?.runtimeCommit === catalog.commit;

const ref = (catalog, component) => ({
  ...catalog.components[component], tag: catalog.tag, schema: catalog.schema, commit: catalog.commit,
});

export function planUpdates({ catalog, state, host, selected, health, nodeMajor, chromeIdle }) {
  if (nodeMajor !== catalog.nodeMajor) throw new Error('Node runtime incompatible with approved release.');
  if (host === 'windows' && (health?.ok !== true || health.schemaVersion !== catalog.schema)) {
    throw new Error('Windows must be online with the matching SQL schema. Updates never migrate or downgrade SQL.');
  }
  for (const component of selected) {
    if (!COMPONENTS.includes(component) || !eligibility(host, component)) throw new Error('Component belongs to a different host.');
    const installed = state.current[component];
    if (component === 'extension' && !chromeIdle && installed?.sha256 !== catalog.components[component].sha256) {
      throw new Error('Confirm Chrome is idle before staging the extension.');
    }
    if (installed?.tag && installed.tag.localeCompare(catalog.tag, 'en', { numeric: true }) > 0) {
      throw new Error('Older release cannot replace current code. Use explicit rollback.');
    }
  }
  return selected.filter((component) => state.current[component]?.sha256 !== catalog.components[component].sha256 ||
    (component === 'windows-backend' && !backendActive(catalog, health)));
}

function recordActivation(state, component, next) {
  state.previous[component] = state.current[component] ?? null;
  state.current[component] = next;
}

async function verifyRollback(root, cache, prior, component, pem, fingerprint) {
  if (!prior?.tag || !/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(prior.tag)) throw new Error('No signed rollback catalog.');
  const catalogDir = path.join(cache, 'approved', prior.tag);
  const catalog = verifyCatalog(await readFile(path.join(catalogDir, CATALOG_ASSET), 'utf8'), prior.tag, pem, { fingerprint });
  if (catalog.components[component].sha256 !== prior.sha256 || catalog.commit !== prior.commit) {
    throw new Error('Rollback record differs from the signed catalog.');
  }
  await stageComponent({ root, cache, catalog, component, file: path.join(catalogDir, catalog.components[component].asset), pem });
}



export async function updateCenter(command, component, options = updatePaths(), { chromeIdle = false } = {}) {
  const { root, host, cache, key, localPort, request, fingerprint } = options;
  if (!cache || !key) throw new Error('Configure the updater cache and trusted public key path.');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const lockName = path.join(cache, 'update.lock');
  const lock = await acquireUpdateLock(lockName);
  let downloads;
  try {
    // Leftover temporary download directories belong to interrupted runs; the lock is held now.
    for (const entry of await readdir(cache, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('.download-')) {
        await rm(path.join(cache, entry.name), { recursive: true, force: true });
      }
    }
    const state = await readState(cache);
    if (command === 'clean') {
      let removed = 0;
      for (const id of [...RUNTIMES, 'vps-backend']) {
        const base = path.join(cache, 'packages', id);
        const keep = new Set([state.current[id]?.sha256, state.previous[id]?.sha256]);
        const entries = await readdir(base, { withFileTypes: true }).catch((error) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        for (const entry of entries) {
          if (entry.isDirectory() && hashPattern.test(entry.name) && !keep.has(entry.name)) {
            await rm(path.join(base, entry.name), { recursive: true, force: true });
            removed++;
          }
        }
      }
      return { removed };
    }
    const pem = await readFile(key);
    const health = host === 'windows' ? await readHealth(localPort) : null;
    const deployer = new Deployer(root);
    if (command === 'rollback') {
      if (!eligibility(host, component) || !Object.hasOwn(state.current, component)) throw new Error('No managed rollback for this component.');
      const prior = state.previous[component];
      if (prior?.tag) await verifyRollback(root, cache, prior, component, pem, fingerprint);
      if (component === 'extension') {
        if (!chromeIdle) throw new Error('Confirm Chrome is idle before staging rollback.');
        const record = deployer.installedRecord();
        if (!prior || record?.previousVersion !== prior.version) throw new Error('Rollback package does not match the managed record.');
        deployer.verifyRelease(prior.version);
        deployer.rollback();
      } else if (component === 'vps-backend') {
        if (!prior) throw new Error('No approved VPS rollback recorded.');
        await vpsSelect(root, prior.commit, { rollback: true });
      } else if (prior && (!hashPattern.test(prior.sha256) ||
          (health?.schemaVersion ?? state.current[component]?.schema) !== prior.schema)) {
        throw new Error('Rollback package is incompatible with the active schema.');
      }
      if (prior) recordActivation(state, component, prior); else delete state.current[component];
      if (component === 'vps-backend') {
        if (state.previous.workspace) recordActivation(state, 'workspace', state.previous.workspace);
        else delete state.current.workspace;
      }
      await writeState(cache, state);
      return { component, version: prior?.version ?? null, activation: activation(component) };
    }
    downloads = await mkdtemp(path.join(cache, '.download-'));
    const catalog = await latestApproved({ downloadDir: downloads, pem, request, fingerprint });
    if (command === 'check') {
      const ext = host === 'windows' ? deployer.installedRecord() : null;
      const bridge = await readFile(path.join(cache, 'bridge-health.json'), 'utf8').then(JSON.parse).catch(() => null);
      return {
        host, latest: catalog?.tag ?? null, components: COMPONENTS.map((id) => ({
          id, installed: id === 'windows-backend' ? health?.version ?? null
            : id === 'extension' ? ext?.version ?? null
              : id === 'windows-bridge' && bridge?.sha256 !== state.current[id]?.sha256 ? null
                : state.current[id]?.version ?? null,
          release: state.current[id]?.tag ?? null,
          available: catalog?.components[id].version ?? null, here: eligibility(host, id),
          update: !!catalog && (catalog.components[id].sha256 !== state.current[id]?.sha256 ||
            id === 'windows-backend' && (health?.version !== catalog.components[id].version || health?.runtimeCommit !== catalog.commit)),
          activation: Object.hasOwn(state.current, id)
            ? id === 'windows-backend' && health?.runtimeCommit === state.current[id]?.commit ? 'running' : activation(id)
            : null,
          rollback: !!state.previous[id] || RUNTIMES.includes(id) && Object.hasOwn(state.current, id),
        })),
      };
    }
    if (command !== 'install' && command !== 'automatic') throw new Error('Unknown updater command.');
    if (!catalog) throw new Error('No approved unified release is available.');
    let selected;
    if (command === 'automatic') {
      const policy = JSON.parse(await readFile(path.join(cache, 'automatic.json'), 'utf8'));
      if (!Array.isArray(policy.components) || policy.components.some((id) => !SAFE_AUTOMATIC.includes(id))) {
        throw new Error('Automatic updates may select only bridge and local Workspace.');
      }
      selected = [...new Set(policy.components)];
    } else {
      selected = component === 'all' ? COMPONENTS.filter((id) => eligibility(host, id)) : [component];
    }
    const updates = planUpdates({ catalog, state, host, selected, health, nodeMajor: Number(process.versions.node.split('.')[0]), chromeIdle });
    if (host === 'windows' && updates.includes('workspace') && health.workspaceUpdates !== true && !updates.includes('windows-backend')) {
      throw new Error('Upgrade the Windows backend before activating Workspace.');
    }
    const approvedDir = path.join(cache, 'approved', catalog.tag);
    await mkdir(approvedDir, { recursive: true });
    // Verify every selected package before activating any component.
    for (const id of updates) {
      const { asset } = catalog.components[id];
      await downloadAsset(catalog.tag, asset, downloads, request);
      await stageComponent({ root, cache, catalog, component: id, file: path.join(downloads, asset), pem });
      await copyFile(path.join(downloads, asset), path.join(approvedDir, asset));
    }
    if (updates.length) await copyFile(path.join(downloads, CATALOG_ASSET), path.join(approvedDir, CATALOG_ASSET));
    if (updates.includes('extension')) {
      const installed = deployer.installedRecord();
      if (!installed || !deployer.verifyInstalled().ok) throw new Error('Stable extension installation is not verified.');
      const release = deployer.verifyRelease(catalog.components.extension.version);
      if (release.version !== installed.version) {
        const compatible = deployer.compatibility(release);
        if (!compatible.ok) throw new Error(compatible.problems.join('; '));
        deployer.verifyRelease(installed.version);
        if (!state.current.extension) state.current.extension = { version: installed.version };
        deployer.deploy(release.version);
      } else {
        // Same version must be byte-identical. A local deploy of the same version leaves foreign
        // files in installed/; recording the signed package over them would silently diverge.
        const a = installed.files || {}, b = release.files || {};
        const same = Object.keys(a).length === Object.keys(b).length && Object.keys(b).every((f) => a[f] === b[f]);
        if (!same) throw new Error(`Installed v${release.version} content differs from the approved release package; use a newer approved version.`);
      }
    }
    if (updates.includes('vps-backend')) {
      const previous = await vpsHead(root);
      await vpsSelect(root, catalog.commit);
      if (!state.current['vps-backend'] && previous !== catalog.commit) {
        state.current['vps-backend'] = { commit: previous, baseline: true };
      }
    }
    for (const id of updates) {
      recordActivation(state, id, ref(catalog, id));
      if (id === 'vps-backend') recordActivation(state, 'workspace', ref(catalog, 'workspace'));
    }
    if (updates.length) await writeState(cache, state);
    return { release: catalog.tag, updated: updates.map((id) => ({ id, activation: activation(id) })) };
  } finally {
    if (downloads) await rm(downloads, { recursive: true, force: true });
    await lock.close();
    await rm(lockName, { force: true });
  }
}

function activation(id) {
  if (id === 'extension') return 'chrome-reload-required';
  if (id === 'windows-backend') return 'backend-restart-required-if-version-changed';
  if (id === 'windows-bridge') return 'next-heartbeat';
  return 'next-request';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, component, ...flags] = process.argv.slice(2);
    const paths = updatePaths();
    if (command === 'recover-backend') console.log(JSON.stringify(await recoverBackend(paths)));
    else if (command === 'start-backend') console.log(JSON.stringify(await startBackend(paths, { recovery: flags.includes('--recovery') })));
    else console.log(JSON.stringify(await updateCenter(command, component, paths, { chromeIdle: flags.includes('--chrome-idle') })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
