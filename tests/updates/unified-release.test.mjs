import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CATALOG_ASSET, packageComponent, signCatalog, stageComponent, verifyCatalog } from '../../tools/update-release.mjs';
import { planUpdates, updateCenter } from '../../tools/update-center.mjs';
import { Deployer } from '../../tools/deploy.mjs';

const sha = (file) => createHash('sha256').update(file).digest('hex');
const commit = 'a'.repeat(40);
const version = '1.0.0';
const tag = 'v' + version;

test('unified signed catalog gates downloads, compatibility, and staged runtime contents', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'drvo-update-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function file(name, content) {
    const absolute = path.join(root, name);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url)));
  manifest.version = version;
  const extension = 'DRVO-Agent-Control-' + version;
  const files = { 'manifest.json': JSON.stringify(manifest), 'src/build-info.js': "export const CHANNEL = 'release';" };
  for (const [name, data] of Object.entries(files)) await file('artifact/release/' + extension + '/' + name, data);
  await file('artifact/release/SHA256SUMS.txt', Object.entries(files).map(([name, data]) => sha(data) + '  ' + extension + '/' + name).join('\n'));
  await file('artifact/PROVENANCE.json', JSON.stringify({ commit, version }));
  for (const name of ['dist/server.js', 'node_modules/native/test.node', 'migrations/006.sql', 'ui/index.html',
    'package.json', 'package-lock.json', 'backend/bridge/heartbeat.mjs', 'central/protocol.mjs',
    'central/catalog.mjs', 'central/task-actions.mjs', 'tools/update-release.mjs', 'tools/update-center.mjs', 'tools/backend-recovery.mjs', 'tools/signed-release.mjs', 'tools/deploy.mjs', 'tools/vps-runtime.mjs', 'backend/ui/index.html', 'central/workspace.mjs', 'central/workspace.css']) {
    await file('source/' + name, 'fixture ' + name);
  }
  const out = path.join(root, 'out');
  for (const component of ['windows-backend', 'windows-bridge', 'workspace', 'vps-backend']) {
    await packageComponent(component, path.join(root, 'source'), out, { version, commit, schema: 6 });
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const fingerprint = sha(publicKey.export({ type: 'spki', format: 'der' }));
  await signCatalog({ extensionRoot: path.join(root, 'artifact'), out, tag, commit, schema: 6,
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), fingerprint });
  const envelope = await readFile(path.join(out, CATALOG_ASSET), 'utf8');
  const catalog = verifyCatalog(envelope, tag, pem, { fingerprint });
  assert.equal(catalog.schema, 6);
  assert.throws(() => verifyCatalog(envelope, 'v1.0.1', pem, { fingerprint }), /incompatible/);
  assert.throws(() => verifyCatalog(envelope, tag, pem), /Untrusted/);

  const eligible = { catalog, state: { current: {} }, host: 'windows', selected: ['workspace', 'extension'],
    health: { ok: true, schemaVersion: 6 }, nodeMajor: 22, chromeIdle: true };
  assert.deepEqual(planUpdates(eligible), ['workspace', 'extension']);
  assert.throws(() => planUpdates({ ...eligible, chromeIdle: false }), /Confirm Chrome/);
  assert.throws(() => planUpdates({ ...eligible, nodeMajor: 24 }), /Node runtime/);
  assert.throws(() => planUpdates({ ...eligible, health: { ok: true, schemaVersion: 5 } }), /SQL schema/);
  assert.throws(() => planUpdates({ ...eligible, selected: ['vps-backend'] }), /different host/);
  const backendRecord = { ...catalog.components['windows-backend'], tag: catalog.tag, schema: 6, commit: catalog.commit };
  const backendState = { current: { 'windows-backend': backendRecord } };
  assert.deepEqual(planUpdates({ ...eligible, state: backendState, selected: ['windows-backend'],
    health: { ok: true, schemaVersion: 6, version: catalog.components['windows-backend'].version, runtimeCommit: 'b'.repeat(40) } }), ['windows-backend'], 'staged backend that is not the running runtime is still pending activation');
  assert.deepEqual(planUpdates({ ...eligible, state: backendState, selected: ['windows-backend'],
    health: { ok: true, schemaVersion: 6, version: catalog.components['windows-backend'].version, runtimeCommit: catalog.commit } }), [], 'active backend needs no reinstall');
  assert.throws(() => planUpdates({ ...eligible, state: { current: { extension: { tag: 'v1.1.0' } } } }), /Older release/);

  const server = createServer((req, res) => {
    assert.equal(req.url, '/health');
    res.end(JSON.stringify({ ok: true, version: '0.3.3', schemaVersion: 6, workspaceUpdates: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const key = path.join(root, 'public.pem');
  await writeFile(key, pem);
  await file('local-data/credentials.json', 'private-fixture');
  const cache = path.join(root, 'local-data', 'updates');
  const options = {
    root, host: 'windows', cache, key, localPort: server.address().port, fingerprint,
    request: async (args) => {
      if (args[1] === 'list') return JSON.stringify([{ tagName: tag }]);
      if (args[1] === 'view') return JSON.stringify({
        isDraft: false, isPrerelease: false, assets: [{ name: CATALOG_ASSET }],
      });
      assert.equal(args[1], 'download');
      const name = args[args.indexOf('--pattern') + 1];
      await copyFile(path.join(out, name), path.join(args[args.indexOf('--dir') + 1], name));
    },
  };
  assert.equal((await updateCenter('check', null, options)).latest, tag);
  const installed = await updateCenter('install', 'workspace', options);
  assert.equal(installed.updated[0].id, 'workspace');
  assert.equal((await updateCenter('check', null, options)).components.find(({ id }) => id === 'workspace').update, false);
  assert.equal((await updateCenter('rollback', 'workspace', options)).version, null);
  assert.equal(JSON.parse(await readFile(path.join(cache, 'current.json'))).current.workspace, undefined);
  assert.equal(await readFile(path.join(root, 'local-data', 'credentials.json'), 'utf8'), 'private-fixture');

  // A local development build of the same version lives in build/ and never blocks or
  // replaces the signed package staged into the production release/ store.
  const prior = '0.9.0';
  const priorDir = path.join(root, 'release', 'DRVO-Agent-Control-' + prior);
  const priorManifest = { ...manifest, version: prior };
  await file(path.relative(root, priorDir) + '/manifest.json', JSON.stringify(priorManifest));
  await file(path.relative(root, priorDir) + '/src/build-info.js', "export const CHANNEL = 'release';");
  await file('release/SHA256SUMS.txt', [['manifest.json', priorManifest], ['src/build-info.js', "export const CHANNEL = 'release';"]]
    .map(([name, body]) => sha(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))) + '  DRVO-Agent-Control-' + prior + '/' + name).join(String.fromCharCode(10)));
  new Deployer(root).deploy(prior);
  const devBuild = path.join(root, 'build', 'DRVO-Agent-Control-' + version);
  await mkdir(devBuild, { recursive: true });
  await writeFile(path.join(devBuild, 'dev-only.js'), 'local development build');
  const installedExtension = await updateCenter('install', 'extension', options, { chromeIdle: true });
  assert.equal(installedExtension.updated[0].id, 'extension');
  assert.equal(JSON.parse(await readFile(path.join(root, 'installed', 'manifest.json'), 'utf8')).version, version);
  assert.equal(existsSync(path.join(root, 'installed', 'dev-only.js')), false, 'local build file never reaches installed/');
  assert.equal(JSON.parse(await readFile(path.join(cache, 'current.json'))).current.extension.tag, tag);
  assert.equal(await readFile(path.join(devBuild, 'dev-only.js'), 'utf8'), 'local development build');

  const asset = path.join(out, catalog.components.workspace.asset);
  const opts = { root, cache: path.join(root, 'cache'), catalog, component: 'workspace', file: asset, pem };
  const staged = await stageComponent(opts);
  await writeFile(path.join(staged, 'unexpected.js'), 'untrusted');
  await assert.rejects(stageComponent(opts), /Unexpected file/);
  await writeFile(asset, Buffer.from('tampered'));
  await assert.rejects(stageComponent(opts), /hash or length/);
});
