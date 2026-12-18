// Windows backend startup and recovery. Runs under Node so PowerShell execution
// policy never blocks the recovery task. The selected runtime is the one recorded
// by the signed update center; recovery never changes that selection.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const START_LOCK_STALE_MS = 5 * 60_000;
const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function recoveryState({ configured, healthy, occupied, maintenance }) {
  if (!configured) return 'not-configured';
  if (healthy) return 'healthy';
  if (maintenance) return 'maintenance';
  if (occupied) return 'port-occupied-unhealthy';
  return 'start';
}

function dataDirectory(env = process.env) {
  if (env.DRVO_DATA_DIR) return env.DRVO_DATA_DIR;
  if (env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'DRVO');
  return null;
}

export async function readHealth(port, fetchImpl = fetch) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const response = await fetchImpl('http://127.0.0.1:' + port + '/health', {
      signal: AbortSignal.timeout(3000), redirect: 'error',
    });
    if (!response.ok) return null;
    const health = await response.json();
    return health?.ok === true && health.version && health.schemaVersion ? health : null;
  } catch { return null; }
}

export async function portIsOccupied(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return await new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    server.once('error', (error) => finish(error.code === 'EADDRINUSE' || error.code === 'EACCES'));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.close(() => finish(false));
    });
  });
}

async function saveWatchdogState(data, state) {
  const status = path.join(data, 'backend-watchdog.json');
  const tmp = status + '.tmp';
  await writeFile(tmp, JSON.stringify({ state, checkedAt: new Date().toISOString() }), 'utf8');
  await rename(tmp, status);
}

async function acquireStartLock(data, port) {
  const lockName = path.join(data, 'backend-start-' + port + '.lock');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await open(lockName, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      return {
        release: async () => {
          await handle.close().catch(() => {});
          await rm(lockName, { force: true }).catch(() => {});
        },
      };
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
    const abandoned = age >= START_LOCK_STALE_MS || (owner !== null && !processAlive(owner));
    if (!abandoned) return null;
    const aside = lockName + '.abandoned-' + process.pid + '-' + Date.now();
    try { await rename(lockName, aside); await rm(aside, { force: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return null;
}

async function readConfig(data) {
  const configPath = path.join(data, 'backend.json');
  if (!existsSync(configPath)) return null;
  const cfg = JSON.parse(await readFile(configPath, 'utf8'));
  const port = Number(cfg.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !cfg.database || !cfg.server) {
    return { invalid: true };
  }
  return { port, database: cfg.database, server: cfg.server };
}

async function selectRuntime(root, cache) {
  const selection = path.join(cache, 'current.json');
  if (!existsSync(selection)) return { backend: path.join(root, 'backend'), runtime: null };
  const state = JSON.parse(await readFile(selection, 'utf8'));
  const runtime = state.current?.['windows-backend'];
  if (!runtime) return { backend: path.join(root, 'backend'), runtime: null };
  const schema = Number(runtime.schema);
  if (!/^[0-9a-f]{64}$/.test(runtime.sha256 ?? '') || !/^[0-9a-f]{40}$/.test(runtime.commit ?? '') ||
      !Number.isInteger(schema) || schema < 1) {
    throw new Error('Invalid managed backend selection.');
  }
  const backend = path.join(cache, 'packages', 'windows-backend', runtime.sha256);
  if (!existsSync(path.join(backend, 'dist', 'server.js'))) throw new Error('Selected backend runtime is missing.');
  return { backend, runtime: { sha256: runtime.sha256, commit: runtime.commit, schema } };
}

function spawnServer({ backend, env, logDir }) {
  mkdirSync(logDir, { recursive: true });
  const out = openSync(path.join(logDir, 'stdout.log'), 'a');
  const err = openSync(path.join(logDir, 'stderr.log'), 'a');
  let child;
  try {
    child = spawn(process.execPath, ['dist/server.js'], {
      cwd: backend, env, detached: true, windowsHide: true, stdio: ['ignore', out, err],
    });
    child.once('error', () => {});
    child.unref();
  } finally {
    closeSync(out);
    closeSync(err);
  }
  return child;
}

async function runRollback({ root, data, cache, port, env }) {
  const updater = env.DRVO_UPDATER_ENTRY || path.join(root, 'tools', 'update-center.mjs');
  const childEnv = {
    ...env, DRVO_SOURCE_ROOT: root, DRVO_DATA_DIR: data, DRVO_UPDATE_CACHE: cache,
    DRVO_LOCAL_PORT: String(port), DRVO_UPDATE_HOST: 'windows',
  };
  return await new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [updater, 'rollback', 'windows-backend'], {
        cwd: root, env: childEnv, windowsHide: true, stdio: 'ignore',
      });
    } catch { resolve(false); return; }
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}

export async function startBackend(paths = {}, options = {}) {
  const env = options.env || process.env;
  const root = options.root || paths.root || ROOT;
  const data = options.data || dataDirectory(env);
  if (!data) throw new Error('Configure the DRVO data directory.');
  const cache = options.cache || paths.cache || env.DRVO_UPDATE_CACHE || path.join(data, 'updates');
  const recovery = options.recovery === true;
  const config = options.port === undefined ? await readConfig(data) : { port: Number(options.port) };
  if (config?.invalid) throw new Error('Invalid backend port.');
  const port = config?.port ?? Number(paths.localPort || 47321);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid backend port.');
  if (recovery && existsSync(path.join(cache, 'update.lock'))) throw new Error('Update lock present; recovery deferred.');

  const lock = await acquireStartLock(data, port);
  if (!lock) return { state: 'starting', port };
  try {
    const health = async () => options.health ? await options.health(port) : await readHealth(port, options.fetch);
    const occupied = async () => options.occupied ? await options.occupied(port) : await portIsOccupied(port);
    const wait = options.sleep || sleep;
    const attempts = options.attempts ?? 20;
    const delayMs = options.delayMs ?? 750;
    const spawnImpl = options.spawnServer || spawnServer;
    const rollback = options.runRollback || runRollback;

    const current = await health();
    if (current) return { state: 'already-running', port, health: current };
    if (await occupied()) throw new Error('Backend port is occupied but health is unavailable; no process was stopped.');

    let rollbackInProgress = env.DRVO_ROLLBACK_IN_PROGRESS === '1' || options.rollbackInProgress === true;
    for (let pass = 0; pass < 2; pass++) {
      const selection = await selectRuntime(root, cache);
      const childEnv = { ...env, DRVO_SOURCE_ROOT: root };
      if (selection.runtime) {
        childEnv.DRVO_MANAGED_SCHEMA = String(selection.runtime.schema);
        childEnv.DRVO_RUNTIME_COMMIT = selection.runtime.commit;
      } else {
        delete childEnv.DRVO_MANAGED_SCHEMA;
        delete childEnv.DRVO_RUNTIME_COMMIT;
      }
      const child = await spawnImpl({ backend: selection.backend, env: childEnv, logDir: path.join(data, 'logs') });
      let result = null;
      for (let i = 0; i < attempts; i++) {
        await wait(delayMs);
        result = await health();
        if (result) break;
      }
      if (result && (!selection.runtime || result.runtimeCommit === selection.runtime.commit)) {
        return { state: 'started', port, health: result, backend: selection.backend, runtime: selection.runtime };
      }
      if (child && !child.killed && child.exitCode == null) child.kill?.();
      if (selection.runtime && !recovery && !rollbackInProgress) {
        if (await rollback({ root, data, cache, port, env })) {
          rollbackInProgress = true;
          continue;
        }
      }
      if (recovery) throw new Error('Backend recovery failed; selected runtime retained for diagnosis.');
      throw new Error('Backend did not reach the selected runtime, and automatic rollback did not recover it.');
    }
    throw new Error('Backend did not reach the selected runtime.');
  } finally {
    await lock.release();
  }
}

export async function recoverBackend(paths = {}, options = {}) {
  const env = options.env || process.env;
  const root = options.root || paths.root || ROOT;
  const data = options.data || dataDirectory(env);
  if (!data) throw new Error('Configure the DRVO data directory.');
  const cache = options.cache || paths.cache || env.DRVO_UPDATE_CACHE || path.join(data, 'updates');
  const configPath = path.join(data, 'backend.json');
  if (!existsSync(configPath)) return { state: 'not-configured' };

  try {
    const config = await readConfig(data);
    if (config?.invalid) {
      await saveWatchdogState(data, 'invalid-config');
      return { state: 'invalid-config' };
    }
    const port = config.port;
    const health = async () => options.health ? await options.health(port) : await readHealth(port, options.fetch);
    const occupied = async () => options.occupied ? await options.occupied(port) : await portIsOccupied(port);
    const healthy = !!(await health());
    const maintenance = existsSync(path.join(cache, 'update.lock'));
    const state = recoveryState({
      configured: true, healthy, maintenance,
      occupied: healthy ? false : await occupied(),
    });
    if (state !== 'start') {
      await saveWatchdogState(data, state);
      return { state, port };
    }
    try {
      const result = await startBackend(paths, { ...options, env, root, data, cache, recovery: true });
      const recovered = result.state === 'started' || result.state === 'already-running';
      await saveWatchdogState(data, recovered ? 'recovered' : 'start-deferred-or-failed');
      return { state: recovered ? 'recovered' : 'start-deferred-or-failed', port, health: result.health };
    } catch (error) {
      await saveWatchdogState(data, 'start-failed');
      throw error;
    }
  } catch (error) {
    await saveWatchdogState(data, 'start-failed').catch(() => {});
    throw error;
  }
}
