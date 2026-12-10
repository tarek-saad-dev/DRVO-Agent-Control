// Stable installation folder: deploy tool + in-extension update check (pure parts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Deployer, extensionIdFromKey } from '../../tools/deploy.mjs';
import { inspectDeployment, checkAndApply } from '../../src/lib/updater.js';

const KEY = JSON.parse(readFileSync(new URL('../../manifest.json', import.meta.url))).key;
const sha = (b) => createHash('sha256').update(b).digest('hex');

/** Minimal fake release tree with SHA256SUMS, like tools/build-release.mjs produces. */
function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'drvo-deploy-'));
  mkdirSync(path.join(root, 'release'), { recursive: true });
  return root;
}
function addRelease(root, version, { files = {}, perms = ['sidePanel', 'storage', 'scripting'], key = KEY, channel = 'release' } = {}) {
  const name = `DRVO-Agent-Control-${version}`;
  const dir = path.join(root, 'release', name);
  const all = {
    'manifest.json': JSON.stringify({ manifest_version: 3, name: 'DRVO', version, key, permissions: perms, host_permissions: ['https://chatgpt.com/*'] }),
    'src/build-info.js': `export const CHANNEL = '${channel}';\n`,
    'src/app.js': `// v${version}\n`,
    'desktop/DRVO-Workspace.cmd': '@echo off\r\n',
    ...files,
  };
  const lines = [];
  for (const [f, c] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), c);
    lines.push(`${sha(Buffer.from(c))}  ${name}/${f}`);
  }
  const sums = path.join(root, 'release', 'SHA256SUMS.txt');
  writeFileSync(sums, (existsSync(sums) ? readFileSync(sums, 'utf8') : '') + lines.join('\n') + '\n');
  return dir;
}

test('extension id is derived from the manifest key (same as Chrome)', () => {
  assert.equal(extensionIdFromKey(KEY), 'eonbilgoipcmbfneflamndjcbifckpmc');
});

test('first deployment into installed/, record + rollback target; local launcher setting preserved', () => {
  const root = makeRoot();
  addRelease(root, '0.2.1');
  const d = new Deployer(root);
  const r = d.deploy('0.2.1', { previousVersion: '0.1.0' });
  assert.deepEqual([r.version, r.from, r.extensionId], ['0.2.1', '0.1.0', 'eonbilgoipcmbfneflamndjcbifckpmc']);
  const rec = d.installedRecord();
  assert.equal(rec.files['manifest.json'], sha(readFileSync(path.join(root, 'installed/manifest.json'))));
  assert.equal(d.verifyInstalled().ok, true);
  writeFileSync(path.join(root, 'installed/desktop/chrome-profile.txt'), 'Profile 3\r\n');
  addRelease(root, '0.2.2', { files: { 'src/new.js': 'x' } });
  d.deploy('0.2.2');
  assert.equal(readFileSync(path.join(root, 'installed/desktop/chrome-profile.txt'), 'utf8'), 'Profile 3\r\n', 'local setting kept');
  assert.equal(d.installedRecord().previousVersion, '0.2.1');
  assert.ok(existsSync(path.join(root, 'installed/src/new.js')));
  assert.ok(readFileSync(path.join(root, 'release/DEPLOYMENTS.jsonl'), 'utf8').trim().split('\n').length === 2);
  assert.ok(!readdirSync(path.join(root, 'installed'), { recursive: true }).some((f) => String(f).endsWith('.drvo-tmp')), 'no temp files left');
});

test('stale files of the previous version are moved out (never deleted); rollback restores the previous version', () => {
  const root = makeRoot();
  addRelease(root, '0.2.1', { files: { 'src/old-only.js': 'old' } });
  addRelease(root, '0.2.2');
  const d = new Deployer(root);
  d.deploy('0.2.1');
  d.deploy('0.2.2');
  assert.ok(!existsSync(path.join(root, 'installed/src/old-only.js')));
  const trash = readdirSync(path.join(root, '_to_delete'));
  assert.ok(trash.some((n) => n.startsWith('stale-')) && existsSync(path.join(root, '_to_delete', trash[0], 'src/old-only.js')));
  const r = d.rollback();
  assert.deepEqual([r.version, r.from], ['0.2.1', '0.2.2']);
  assert.equal(JSON.parse(readFileSync(path.join(root, 'installed/manifest.json'), 'utf8')).version, '0.2.1');
  assert.ok(existsSync(path.join(root, 'installed/src/old-only.js')));
  assert.equal(d.verifyInstalled().ok, true);
});

test('refusals: tampered release, different key, dev channel, new permissions, same version, concurrent deploy', () => {
  const root = makeRoot();
  addRelease(root, '0.2.1');
  const d = new Deployer(root);
  d.deploy('0.2.1');
  const dir = addRelease(root, '0.2.2');
  writeFileSync(path.join(dir, 'src/app.js'), '// tampered\n');
  assert.throws(() => d.deploy('0.2.2'), /checksum mismatch src\/app.js/);
  addRelease(root, '0.2.3', { files: { 'src/extra.js': 'x' } });
  writeFileSync(path.join(root, 'release/DRVO-Agent-Control-0.2.3/src/unlisted.js'), 'x');
  assert.throws(() => d.deploy('0.2.3'), /unlisted files present/);
  addRelease(root, '0.2.4', { key: 'AAAA' });
  assert.throws(() => d.deploy('0.2.4'), /different extension key/);
  addRelease(root, '0.2.5', { channel: 'dev' });
  assert.throws(() => d.deploy('0.2.5'), /channel 'dev'/);
  addRelease(root, '0.2.6', { perms: ['sidePanel', 'storage', 'scripting', 'tabs'] });
  assert.throws(() => d.deploy('0.2.6'), /new permissions: tabs/);
  assert.equal(d.deploy('0.2.6', { acceptPermissionChange: true }).version, '0.2.6');
  assert.throws(() => d.deploy('0.2.6'), /already installed/);
  writeFileSync(path.join(root, 'installed.deploy.lock'), JSON.stringify({ state: 'active', at: new Date().toISOString() }));
  assert.throws(() => d.deploy('0.2.1', { force: true }), /another deployment is running/);
  writeFileSync(path.join(root, 'installed.deploy.lock'), JSON.stringify({ state: 'active', at: new Date(Date.now() - 20 * 60_000).toISOString() }));
  assert.equal(d.deploy('0.2.1', { force: true }).version, '0.2.1', 'abandoned lock (>15 min) is taken over');
  assert.equal(JSON.parse(readFileSync(path.join(root, 'installed.deploy.lock'), 'utf8')).state, 'released', 'lock released by overwrite, not deleted');
  d.deploy('0.2.6', { force: true, acceptPermissionChange: true });
  assert.equal(JSON.parse(readFileSync(path.join(root, 'installed/manifest.json'), 'utf8')).version, '0.2.6', 'refusals changed nothing');
});

test('manifest.json is written last: a deployment interrupted before it leaves the running version unchanged', () => {
  const root = makeRoot();
  addRelease(root, '0.2.1');
  const d = new Deployer(root);
  d.deploy('0.2.1');
  // simulate a crash after files + record, before the manifest: write record for 0.2.2 but keep manifest 0.2.1
  const rec = d.installedRecord();
  writeFileSync(path.join(root, 'installed/deploy.json'), JSON.stringify({ ...rec, version: '0.2.2' }));
  assert.equal(d.verifyInstalled().ok, false);
});

test('retention keeps installed + rollback target + newest release; retired ones are moved and their checksum lines removed', () => {
  const root = makeRoot();
  for (const v of ['0.1.0', '0.2.0', '0.2.1', '0.2.2']) addRelease(root, v);
  const d = new Deployer(root);
  assert.deepEqual(d.retentionPlan().retire, [], 'nothing is retired before installed/ exists (Chrome may run any release folder)');
  d.deploy('0.2.1', { previousVersion: '0.1.0' });
  assert.deepEqual(d.retentionPlan(), { keep: ['0.1.0', '0.2.1', '0.2.2'], retire: ['0.2.0'] });
  d.applyRetention();
  assert.deepEqual(d.releases(), ['0.1.0', '0.2.1', '0.2.2']);
  assert.ok(!readFileSync(path.join(root, 'release/SHA256SUMS.txt'), 'utf8').includes('0.2.0/'));
  assert.equal(d.verifyRelease('0.1.0').version, '0.1.0', 'kept releases still verify');
  cpSync(path.join(root, '_to_delete'), path.join(root, 'x'), { recursive: true });
});

// ---------- in-extension update check ----------
const enc = (s) => new TextEncoder().encode(s).buffer;
function fakeDisk(files) { return async (p) => (p in files ? enc(files[p]) : null); }
function deployed(version, files) {
  const all = { 'manifest.json': JSON.stringify({ version }), ...files };
  const rec = { version, extensionId: 'eon', files: Object.fromEntries(Object.entries(all).map(([k, v]) => [k, sha(Buffer.from(v))])) };
  return { ...all, 'deploy.json': JSON.stringify(rec) };
}

test('update check: current / ready / deferred while busy / applies when idle', async () => {
  const disk = deployed('0.2.2', { 'src/a.js': 'a' });
  assert.equal((await inspectDeployment({ running: '0.2.2', extensionId: 'eon', read: fakeDisk(disk) })).state, 'current');
  const ready = await inspectDeployment({ running: '0.2.1', extensionId: 'eon', read: fakeDisk(disk) });
  assert.deepEqual([ready.state, ready.deployed, ready.files], ['ready', '0.2.2', 2]);
  let reloads = 0;
  const busy = await checkAndApply({ running: '0.2.1', extensionId: 'eon', read: fakeDisk(disk), isIdle: async () => false, reload: () => reloads++ });
  assert.equal(busy.state, 'deferred');
  assert.equal(reloads, 0, 'never reloads during a send');
  const go = await checkAndApply({ running: '0.2.1', extensionId: 'eon', read: fakeDisk(disk), isIdle: async () => true, reload: () => reloads++ });
  assert.equal(go.state, 'applying');
  assert.equal(reloads, 1);
});

test('update check never applies partial, tampered or foreign deployments', async () => {
  let reloads = 0;
  const run = (files, running = '0.2.1') => checkAndApply({ running, extensionId: 'eon', read: fakeDisk(files), isIdle: async () => true, reload: () => reloads++ });
  const good = deployed('0.2.2', { 'src/a.js': 'a' });
  assert.match((await run({ ...good, 'src/a.js': 'tampered' })).reason, /checksum mismatch src\/a.js/);
  const { 'src/a.js': _, ...missing } = good;
  assert.match((await run(missing)).reason, /missing file src\/a.js/);
  assert.match((await run({ ...good, 'deploy.json': JSON.stringify({ ...JSON.parse(good['deploy.json']), version: '0.2.3' }) })).reason, /does not match manifest/);
  const { 'deploy.json': __, ...norecord } = good;
  assert.match((await run(norecord)).reason, /no deployment record/);
  assert.equal((await run({ ...good, 'deploy.json': JSON.stringify({ ...JSON.parse(good['deploy.json']), extensionId: 'other' }) })).state, 'refused');
  assert.equal(reloads, 0);
});
