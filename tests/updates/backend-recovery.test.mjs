import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { portIsOccupied, recoveryState, recoverBackend, startBackend } from '../../tools/backend-recovery.mjs';

const healthy = { ok: true, version: '0.3.13', schemaVersion: 7 };

async function fixture(t, { config = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'drvo-backend-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  const data = path.join(dir, 'data');
  const cache = path.join(data, 'updates');
  await mkdir(path.join(root, 'backend', 'dist'), { recursive: true });
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(root, 'backend', 'dist', 'server.js'), '');
  if (config) {
    await writeFile(path.join(data, 'backend.json'), JSON.stringify({
      port: 47321, database: 'DRVO_AgentControl', server: 'localhost',
    }));
  }
  return {
    dir, root, data, cache,
    paths: { root, host: 'windows', cache, key: path.join(data, 'public.pem'), localPort: 47321 },
  };
}

async function managed(f, sha, commit, schema = 7) {
  const backend = path.join(f.cache, 'packages', 'windows-backend', sha);
  await mkdir(path.join(backend, 'dist'), { recursive: true });
  await writeFile(path.join(backend, 'dist', 'server.js'), '');
  await writeFile(path.join(f.cache, 'current.json'), JSON.stringify({
    current: { 'windows-backend': { sha256: sha, commit, schema, version: '0.3.13', tag: 'v0.6.21' } },
  }));
  return backend;
}

const status = async (f) => JSON.parse(await readFile(path.join(f.data, 'backend-watchdog.json'), 'utf8'));

test('recovery decision order matches the existing watchdog policy', () => {
  assert.equal(recoveryState({ configured: false, healthy: false, occupied: false, maintenance: false }), 'not-configured');
  assert.equal(recoveryState({ configured: true, healthy: true, occupied: true, maintenance: false }), 'healthy');
  assert.equal(recoveryState({ configured: true, healthy: false, occupied: false, maintenance: true }), 'maintenance');
  assert.equal(recoveryState({ configured: true, healthy: false, occupied: true, maintenance: false }), 'port-occupied-unhealthy');
  assert.equal(recoveryState({ configured: true, healthy: false, occupied: false, maintenance: false }), 'start');
});

test('recovery returns not-configured without writing status when backend.json is absent', async (t) => {
  const f = await fixture(t, { config: false });
  const result = await recoverBackend(f.paths, { data: f.data, cache: f.cache, env: {} });
  assert.equal(result.state, 'not-configured');
  assert.equal(existsSync(path.join(f.data, 'backend-watchdog.json')), false);
});

test('recovery records healthy, maintenance and occupied states without starting a server', async (t) => {
  const f = await fixture(t);
  let spawned = 0;
  const spawnServer = async () => { spawned++; return { kill() {} }; };

  let result = await recoverBackend(f.paths, {
    data: f.data, cache: f.cache, env: {}, spawnServer,
    health: async () => healthy, occupied: async () => { throw new Error('must not probe occupied port'); },
  });
  assert.equal(result.state, 'healthy');
  assert.equal((await status(f)).state, 'healthy');

  await writeFile(path.join(f.cache, 'update.lock'), '');
  result = await recoverBackend(f.paths, {
    data: f.data, cache: f.cache, env: {}, spawnServer,
    health: async () => null, occupied: async () => false,
  });
  assert.equal(result.state, 'maintenance');
  assert.equal((await status(f)).state, 'maintenance');
  await rm(path.join(f.cache, 'update.lock'));

  result = await recoverBackend(f.paths, {
    data: f.data, cache: f.cache, env: {}, spawnServer,
    health: async () => null, occupied: async () => true,
  });
  assert.equal(result.state, 'port-occupied-unhealthy');
  assert.equal((await status(f)).state, 'port-occupied-unhealthy');
  assert.equal(spawned, 0);
});

test('recovery rejects invalid config and records invalid-config', async (t) => {
  const f = await fixture(t, { config: false });
  await writeFile(path.join(f.data, 'backend.json'), JSON.stringify({ port: 0, database: 'DRVO', server: 'localhost' }));
  const result = await recoverBackend(f.paths, { data: f.data, cache: f.cache, env: {} });
  assert.equal(result.state, 'invalid-config');
  assert.equal((await status(f)).state, 'invalid-config');
});

test('recovery replaces a stale status with start-failed on a malformed config', async (t) => {
  const f = await fixture(t, { config: false });
  await writeFile(path.join(f.data, 'backend-watchdog.json'), JSON.stringify({ state: 'healthy' }));
  await writeFile(path.join(f.data, 'backend.json'), '{broken');
  await assert.rejects(() => recoverBackend(f.paths, { data: f.data, cache: f.cache, env: {} }));
  assert.equal((await status(f)).state, 'start-failed');
});

test('recovery starts the unmanaged backend and records recovered', async (t) => {
  const f = await fixture(t);
  let spawned = null;
  const result = await recoverBackend(f.paths, {
    data: f.data, cache: f.cache, env: {}, attempts: 2, delayMs: 1,
    health: async () => spawned ? healthy : null,
    occupied: async () => false,
    spawnServer: async (input) => { spawned = input; return { kill() {} }; },
  });
  assert.equal(result.state, 'recovered');
  assert.equal(spawned.backend, path.join(f.root, 'backend'));
  assert.equal(spawned.env.DRVO_SOURCE_ROOT, f.root);
  assert.equal(spawned.env.DRVO_MANAGED_SCHEMA, undefined);
  assert.equal((await status(f)).state, 'recovered');
});

test('recovery starts the signed managed runtime with its schema and commit', async (t) => {
  const f = await fixture(t);
  const sha = 'a'.repeat(64);
  const commit = 'b'.repeat(40);
  const backend = await managed(f, sha, commit);
  let spawned = null;
  const result = await recoverBackend(f.paths, {
    data: f.data, cache: f.cache, env: {}, attempts: 2, delayMs: 1,
    health: async () => spawned ? { ...healthy, runtimeCommit: commit } : null,
    occupied: async () => false,
    spawnServer: async (input) => { spawned = input; return { kill() {} }; },
  });
  assert.equal(result.state, 'recovered');
  assert.equal(spawned.backend, backend);
  assert.equal(spawned.env.DRVO_MANAGED_SCHEMA, '7');
  assert.equal(spawned.env.DRVO_RUNTIME_COMMIT, commit);
});

test('recovery failure keeps the selected runtime and never rolls back', async (t) => {
  const f = await fixture(t);
  const sha = 'c'.repeat(64);
  const commit = 'd'.repeat(40);
  await managed(f, sha, commit);
  let rollbackCalls = 0;
  await assert.rejects(() => recoverBackend(f.paths, {
    data: f.data, cache: f.cache, env: {}, attempts: 1, delayMs: 1,
    health: async () => null, occupied: async () => false,
    spawnServer: async () => ({ kill() {} }),
    runRollback: async () => { rollbackCalls++; return true; },
  }), /Backend recovery failed; selected runtime retained/);
  assert.equal(rollbackCalls, 0);
  assert.equal((await status(f)).state, 'start-failed');
});

test('manual start rolls back once and starts the previous signed runtime', async (t) => {
  const f = await fixture(t);
  const shaA = 'e'.repeat(64);
  const shaB = 'f'.repeat(64);
  const commitA = '1'.repeat(40);
  const commitB = '2'.repeat(40);
  const backendA = await managed(f, shaA, commitA);
  const backendB = path.join(f.cache, 'packages', 'windows-backend', shaB);
  const spawned = [];
  let rolledBack = false;
  const result = await startBackend(f.paths, {
    data: f.data, cache: f.cache, env: {}, attempts: 1, delayMs: 1,
    health: async () => {
      const last = spawned.at(-1);
      if (rolledBack && last === backendB) return { ...healthy, runtimeCommit: commitB };
      return null;
    },
    occupied: async () => false,
    spawnServer: async (input) => { spawned.push(input.backend); return { kill() {} }; },
    runRollback: async () => {
      rolledBack = true;
      await mkdir(path.join(backendB, 'dist'), { recursive: true });
      await writeFile(path.join(backendB, 'dist', 'server.js'), '');
      await writeFile(path.join(f.cache, 'current.json'), JSON.stringify({
        current: { 'windows-backend': { sha256: shaB, commit: commitB, schema: 7, version: '0.3.12', tag: 'v0.6.20' } },
      }));
      return true;
    },
  });
  assert.equal(result.state, 'started');
  assert.deepEqual(spawned, [backendA, backendB]);
  assert.equal(result.runtime.commit, commitB);
  assert.equal(rolledBack, true);
});

test('recovery defers while the updater lock exists', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.cache, 'update.lock'), '');
  await assert.rejects(() => startBackend(f.paths, {
    data: f.data, cache: f.cache, env: {}, recovery: true,
    health: async () => null, occupied: async () => false,
  }), /Update lock present; recovery deferred/);
});

test('port probe distinguishes a bound localhost port from a free port', async (t) => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  assert.equal(await portIsOccupied(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await portIsOccupied(port), false);
});
