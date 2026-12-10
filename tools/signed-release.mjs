import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Deployer, extensionIdFromKey } from './deploy.mjs';

const REPO = 'tarek-saad-dev/DRVO-Agent-Control';
const ID = 'eonbilgoipcmbfneflamndjcbifckpmc';
const ASSET = 'drvo-extension.signed.json';
const MAX_BYTES = 8 * 1024 * 1024;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = (content) => createHash('sha256').update(content).digest('hex');

function releaseTag(version) {
  if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)) throw new Error('Expected a numeric extension version');
  return 'v' + version;
}

function releasePath(file) {
  const parts = file.split('/');
  if (!parts.every((p) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(p) && !p.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw new Error('Unsafe release path');
  return parts.join('/');
}

export function signRelease(root, version, pem) {
  const tag = releaseTag(version);
  const rel = new Deployer(root).verifyRelease(version);
  if (rel.channel !== 'release' || rel.manifest.version !== version || extensionIdFromKey(rel.manifest.key) !== ID) {
    throw new Error('Cannot sign an incompatible DRVO release');
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 signing key is required');
  const files = Object.keys(rel.files).sort().map((file) => {
    const body = readFileSync(path.join(rel.dir, releasePath(file)));
    if (hash(body) !== rel.files[file]) throw new Error('Release changed during signing');
    return [file, body.toString('base64')];
  });
  const payload = Buffer.from(JSON.stringify({ format: 1, repo: REPO, tag, files }));
  return JSON.stringify({ payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') });
}

export function stageSignedRelease(root, version, envelope, pem) {
  const tag = releaseTag(version);
  if (Buffer.byteLength(envelope) > MAX_BYTES) throw new Error('Signed release exceeds size limit');
  const { payload, signature } = JSON.parse(envelope);
  const bytes = Buffer.from(payload, 'base64');
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, Buffer.from(signature, 'base64'))) {
    throw new Error('Untrusted DRVO release signature');
  }
  const signed = JSON.parse(bytes);
  if (signed.format !== 1 || signed.repo !== REPO || signed.tag !== tag || !Array.isArray(signed.files)) {
    throw new Error('Release signature does not bind to the requested repository and version');
  }
  const files = new Map();
  const names = new Set();
  for (const [name, encoded] of signed.files) {
    const file = releasePath(name);
    if (names.has(file.toLowerCase())) throw new Error('Duplicate release path');
    names.add(file.toLowerCase());
    files.set(file, Buffer.from(encoded, 'base64'));
  }
  const manifest = JSON.parse(files.get('manifest.json'));
  if (manifest.version !== version || extensionIdFromKey(manifest.key) !== ID ||
      !/CHANNEL\s*=\s*'release'/.test(files.get('src/build-info.js')?.toString() || '')) {
    throw new Error('Incompatible extension version, identity, or release channel');
  }
  const base = path.join(root, 'release');
  const folder = 'DRVO-Agent-Control-' + version;
  const destination = path.join(base, folder);
  mkdirSync(base, { recursive: true });
  if (existsSync(destination)) {
    const existing = new Deployer(root).verifyRelease(version);
    if (Object.keys(existing.files).length === files.size &&
        [...files].every(([file, body]) => existing.files[file] === hash(body))) return destination;
    throw new Error('A different package already uses this version. Use a fresh approved version.');
  }
  const temporary = mkdtempSync(path.join(base, '.receive-'));
  try {
    for (const [file, body] of files) {
      const target = path.join(temporary, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, body, { flag: 'wx' });
    }
    renameSync(temporary, destination);
    appendFileSync(path.join(base, 'SHA256SUMS.txt'), '\n' + [...files].map(([file, body]) =>
      hash(body) + '  ' + folder + '/' + file).join('\n') + '\n');
    new Deployer(root).verifyRelease(version);
    return destination;
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, version, keyFile, output] = process.argv.slice(2);
  try {
    if (!keyFile || (cmd !== 'receive' && !(cmd === 'sign' && output))) throw new Error(
      'Usage: signed-release.mjs sign <version> <private-key-file> <output-dir> | receive <version> <trusted-public-key-file>');
    const key = readFileSync(keyFile);
    if (cmd === 'sign') {
      writeFileSync(path.join(output, ASSET), signRelease(ROOT, version, key), { flag: 'wx' });
    } else {
      const download = mkdtempSync(path.join(tmpdir(), 'drvo-receive-'));
      try {
        execFileSync('gh', ['release', 'download', releaseTag(version), '--repo', REPO, '--pattern', ASSET, '--dir', download],
          { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
        const asset = path.join(download, ASSET);
        if (statSync(asset).size > MAX_BYTES) throw new Error('Signed release exceeds size limit');
        console.log('Verified and staged: ' + stageSignedRelease(ROOT, version, readFileSync(asset, 'utf8'), key));
      } finally {
        rmSync(download, { recursive: true, force: true });
      }
    }
  } catch (error) {
    console.error(error.status ? 'GitHub release download failed. Check local GitHub CLI authentication and release availability.' : error.message);
    process.exitCode = 1;
  }
}
