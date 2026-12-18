import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateCenter } from '../../tools/update-center.mjs';
import { buildRelease } from '../../tools/build-release.mjs';
import { stageSignedRelease } from '../../tools/signed-release.mjs';

const rootPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../..');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'drvo-updater-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const keyFile = path.join(dir, 'public.pem');
  await writeFile(keyFile, pem);
  const cache = path.join(dir, 'cache');
  await mkdir(cache, { recursive: true });
  const fingerprint = sha(publicKey.export({ type: 'spki', format: 'der' }));
  const options = {
    root: path.join(dir, 'repo'), host: 'windows', cache, key: keyFile, localPort: 1, fingerprint,
    request: async (args) => { assert.equal(args[1], 'list'); return '[]'; },
  };
  await mkdir(options.root, { recursive: true });
  return { dir, cache, options };
}

test('abandoned update lock with a dead owner process is recovered', async (t) => {
  const f = await fixture(t);
  const lock = path.join(f.cache, 'update.lock');
  await writeFile(lock, JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
  const result = await updateCenter('check', null, f.options);
  assert.equal(result.latest, null);
  assert.equal(existsSync(lock), false, 'lock released after the command');
});

test('abandoned legacy empty lock is recovered by age, recent lock is refused and kept', async (t) => {
  const f = await fixture(t);
  const lock = path.join(f.cache, 'update.lock');
  await writeFile(lock, '');
  const old = new Date(Date.now() - 20 * 60_000);
  await utimes(lock, old, old);
  await updateCenter('check', null, f.options);
  assert.equal(existsSync(lock), false);

  await writeFile(lock, '');
  await assert.rejects(() => updateCenter('check', null, f.options), /An update is in progress or needs recovery/);
  assert.equal(await readFile(lock, 'utf8'), '');
  await rm(lock);
});

test('active updater lock is never removed or bypassed', async (t) => {
  const f = await fixture(t);
  const lock = path.join(f.cache, 'update.lock');
  const content = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  await writeFile(lock, content);
  await assert.rejects(() => updateCenter('check', null, f.options), /An update is in progress or needs recovery/);
  assert.equal(await readFile(lock, 'utf8'), content);
  assert.equal((await stat(lock)).isFile(), true);
  await rm(lock);
});

test('stale download directory from an interrupted run is removed after the lock is held', async (t) => {
  const f = await fixture(t);
  const leftover = path.join(f.cache, '.download-leftover');
  await mkdir(leftover);
  await writeFile(path.join(leftover, 'partial.bin'), 'partial');
  await updateCenter('check', null, f.options);
  await assert.rejects(access(leftover), /ENOENT/);
});

test('local builds use build/ and release/ stays reserved for verified signed packages', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8'));
  const rel = buildRelease();
  try {
    assert.equal(path.dirname(rel.dest), path.join(rootPath, 'build'));
    assert.equal(path.basename(rel.dest), 'DRVO-Agent-Control-' + manifest.version);
  } finally {
    rmSync(rel.dest, { recursive: true, force: true });
  }
  assert.throws(() => buildRelease({ outDir: path.join(rootPath, 'release') }),
    /reserved for verified signed packages/);
});

test('signed release staging ignores a local build of the same version and verifies the package', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drvo-signed-stage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8'));
  manifest.version = '9.9.9';
  const files = [['manifest.json', JSON.stringify(manifest)], ['src/build-info.js', "export const CHANNEL = 'release';\n"]];
  const payload = Buffer.from(JSON.stringify({
    format: 1, repo: 'tarek-saad-dev/DRVO-Agent-Control', tag: 'v9.9.9',
    files: files.map(([name, body]) => [name, Buffer.from(body).toString('base64')]),
  }));
  const envelope = JSON.stringify({ payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') });
  // A local developer build of the same version with different content must not collide.
  const localBuild = path.join(dir, 'build', 'DRVO-Agent-Control-9.9.9');
  await mkdir(localBuild, { recursive: true });
  await writeFile(path.join(localBuild, 'dev-only.js'), 'local development build');

  const staged = stageSignedRelease(dir, '9.9.9', envelope, pem);
  assert.equal(staged, path.join(dir, 'release', 'DRVO-Agent-Control-9.9.9'));
  assert.equal(await readFile(path.join(staged, 'src/build-info.js'), 'utf8'), "export const CHANNEL = 'release';\n");
  assert.equal(await readFile(path.join(localBuild, 'dev-only.js'), 'utf8'), 'local development build');
  assert.equal(stageSignedRelease(dir, '9.9.9', envelope, pem), staged, 'same signed package is idempotent');
  await writeFile(path.join(staged, 'dev-only.js'), 'tampered');
  assert.throws(() => stageSignedRelease(dir, '9.9.9', envelope, pem), /checksum mismatch|different package|unlisted files present/);
});
