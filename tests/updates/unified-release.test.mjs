import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Deployer } from '../../tools/deploy.mjs';
import { CATALOG_ASSET, packageComponent, signCatalog, stageComponent, verifyCatalog } from '../../tools/update-release.mjs';
import { planUpdates, updateCenter, updatePaths } from '../../tools/update-center.mjs';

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
    'central/catalog.mjs', 'central/task-actions.mjs', 'tools/update-release.mjs', 'tools/update-center.mjs', 'tools/signed-release.mjs', 'tools/deploy.mjs', 'tools/vps-runtime.mjs', 'backend/ui/index.html', 'central/workspace.mjs', 'central/workspace.css']) {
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

  const asset = path.join(out, catalog.components.workspace.asset);
  const opts = { root, cache: path.join(root, 'cache'), catalog, component: 'workspace', file: asset, pem };
  const staged = await stageComponent(opts);
  await writeFile(path.join(staged, 'unexpected.js'), 'untrusted');
  await assert.rejects(stageComponent(opts), /Unexpected file/);
  await writeFile(asset, Buffer.from('tampered'));
  await assert.rejects(stageComponent(opts), /hash or length/);
});

test('extension updates reuse a verified deployment outside the backend source root', async (t) => {
  const sourceRoot = await mkdtemp(path.join(tmpdir(), 'drvo-source-root-'));
  const installRoot = await mkdtemp(path.join(tmpdir(), 'drvo-install-root-'));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  t.after(() => rm(installRoot, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url)));
  const writeRelease = async (root, extensionVersion, withSums = true) => {
    const name = 'DRVO-Agent-Control-' + extensionVersion;
    const files = {
      'manifest.json': JSON.stringify({ ...manifest, version: extensionVersion }),
      'src/build-info.js': "export const CHANNEL = 'release';\n",
      'src/app.js': `// v${extensionVersion}\n`,
    };
    const lines = [];
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(root, 'release', name, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
      lines.push(`${sha(Buffer.from(content))}  ${name}/${file}`);
    }
    if (withSums) await writeFile(path.join(root, 'release', 'SHA256SUMS.txt'), lines.join('\n') + '\n');
  };

  // Existing deployment config and signed rollback release stay in the Chrome install root.
  await writeRelease(installRoot, '0.9.0');
  const deployed = new Deployer(installRoot).deploy('0.9.0', { previousVersion: '0.8.0' });
  assert.equal(deployed.version, '0.9.0');
  await mkdir(path.join(installRoot, 'installed', 'desktop'), { recursive: true });
  await writeFile(path.join(installRoot, 'installed', 'desktop', 'chrome-profile.txt'), 'Profile 5\r\n');

  const version = '1.0.0', tag = 'v' + version, commit = 'a'.repeat(40);
  await writeRelease(path.join(sourceRoot, 'artifact'), version);
  await writeFile(path.join(sourceRoot, 'artifact', 'PROVENANCE.json'), JSON.stringify({ commit, version }));
  for (const name of ['dist/server.js', 'node_modules/native/test.node', 'migrations/006.sql', 'ui/index.html',
    'package.json', 'package-lock.json', 'backend/bridge/heartbeat.mjs', 'central/protocol.mjs',
    'central/catalog.mjs', 'central/task-actions.mjs', 'tools/update-release.mjs', 'tools/update-center.mjs', 'tools/signed-release.mjs', 'tools/deploy.mjs', 'tools/vps-runtime.mjs', 'backend/ui/index.html', 'central/workspace.mjs', 'central/workspace.css']) {
    const target = path.join(sourceRoot, 'source', name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'fixture ' + name);
  }
  const out = path.join(sourceRoot, 'out');
  for (const component of ['windows-backend', 'windows-bridge', 'workspace', 'vps-backend']) {
    await packageComponent(component, path.join(sourceRoot, 'source'), out, { version, commit, schema: 6 });
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const fingerprint = sha(publicKey.export({ type: 'spki', format: 'der' }));
  await signCatalog({ extensionRoot: path.join(sourceRoot, 'artifact'), out, tag, commit, schema: 6,
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), fingerprint });
  const server = createServer((req, res) => {
    res.end(JSON.stringify({ ok: true, version: '0.3.3', schemaVersion: 6, workspaceUpdates: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const key = path.join(sourceRoot, 'public.pem');
  await writeFile(key, pem);
  const options = {
    root: sourceRoot, extensionRoot: installRoot, host: 'windows', cache: path.join(sourceRoot, 'cache'), key,
    localPort: server.address().port, fingerprint,
    request: async (args) => {
      if (args[1] === 'list') return JSON.stringify([{ tagName: tag }]);
      if (args[1] === 'view') return JSON.stringify({ isDraft: false, isPrerelease: false, assets: [{ name: CATALOG_ASSET }] });
      assert.equal(args[1], 'download');
      const name = args[args.indexOf('--pattern') + 1];
      await copyFile(path.join(out, name), path.join(args[args.indexOf('--dir') + 1], name));
    },
  };
  const paths = updatePaths(sourceRoot, installRoot);
  assert.equal(paths.root, sourceRoot);
  assert.equal(paths.extensionRoot, installRoot);
  assert.equal((await updateCenter('check', null, options)).components.find(({ id }) => id === 'extension').installed, '0.9.0');
  const previousExtensionRoot = process.env.DRVO_EXTENSION_ROOT;
  try {
    process.env.DRVO_EXTENSION_ROOT = installRoot;
    const legacyPaths = { ...options };
    delete legacyPaths.extensionRoot;
    assert.equal((await updateCenter('check', null, legacyPaths)).components.find(({ id }) => id === 'extension').installed, '0.9.0',
      'older bootstrap paths still honor DRVO_EXTENSION_ROOT');
    assert.equal(updatePaths(sourceRoot).extensionRoot, installRoot);
  } finally {
    if (previousExtensionRoot === undefined) delete process.env.DRVO_EXTENSION_ROOT;
    else process.env.DRVO_EXTENSION_ROOT = previousExtensionRoot;
  }
  const installed = await updateCenter('install', 'extension', options, { chromeIdle: true });
  assert.deepEqual(installed.updated, [{ id: 'extension', activation: 'chrome-reload-required' }]);
  assert.equal(JSON.parse(await readFile(path.join(installRoot, 'installed', 'manifest.json'), 'utf8')).version, version);
  const record = JSON.parse(await readFile(path.join(installRoot, 'installed', 'deploy.json'), 'utf8'));
  assert.equal(record.version, version);
  assert.equal(record.previousVersion, '0.9.0');
  assert.equal(await readFile(path.join(installRoot, 'installed', 'desktop', 'chrome-profile.txt'), 'utf8'), 'Profile 5\r\n');
  assert.equal(new Deployer(installRoot).verifyInstalled().ok, true);
  assert.equal(existsSync(path.join(sourceRoot, 'installed')), false, 'backend source root is not modified');
  assert.equal(existsSync(path.join(sourceRoot, 'release')), false, 'extension release is staged into the install root');
  const rolledBack = await updateCenter('rollback', 'extension', options, { chromeIdle: true });
  assert.equal(rolledBack.version, '0.9.0');
  assert.equal(JSON.parse(await readFile(path.join(installRoot, 'installed', 'manifest.json'), 'utf8')).version, '0.9.0');
  assert.equal(await readFile(path.join(installRoot, 'installed', 'desktop', 'chrome-profile.txt'), 'utf8'), 'Profile 5\r\n');
});
