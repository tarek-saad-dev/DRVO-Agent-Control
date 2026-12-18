import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';
import { signRelease, stageSignedRelease } from './signed-release.mjs';

export const REPO = 'tarek-saad-dev/DRVO-Agent-Control';
export const CATALOG_ASSET = 'drvo-update.signed.json';
export const COMPONENTS = ['extension', 'windows-backend', 'windows-bridge', 'workspace', 'vps-backend'];
export const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
export const COMMIT = /^[0-9a-f]{40}$/;
const FINGERPRINT = '2e359e56c3b401e31c8f9246b2f5bc04648eeb8cccb4579475edb71cb4f83f77';
const LIMIT = 128 * 1024 * 1024;
const run = promisify(execFile);
const roots = {
  'windows-backend': ['dist', 'node_modules', 'migrations', 'ui', 'package.json', 'package-lock.json'],
  'windows-bridge': ['backend/bridge', 'central/protocol.mjs', 'central/catalog.mjs', 'central/task-actions.mjs', 'tools/update-release.mjs', 'tools/update-center.mjs', 'tools/backend-recovery.mjs', 'tools/signed-release.mjs', 'tools/deploy.mjs', 'tools/vps-runtime.mjs'],
  workspace: ['backend/ui/index.html', 'central/workspace.mjs', 'central/workspace.css'],
  'vps-backend': ['central'],
};
const assetName = (component) => component === 'extension' ? 'drvo-extension.signed.json' : 'drvo-' + component + '.json.gz';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const exact = (value, keys) => value && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function safeName(component, name) {
  return typeof name === 'string' && roots[component]?.some((root) => name === root || name.startsWith(root + '/')) &&
    name.split('/').every((part) => part && !/[\\:*?"<>|\x00-\x1f]/.test(part) &&
      !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

function validateCatalog(catalog, tag) {
  if (!exact(catalog, ['format', 'repository', 'tag', 'commit', 'schema', 'protocol', 'nodeMajor', 'components']) ||
      catalog.format !== 1 || catalog.repository !== REPO || catalog.tag !== tag ||
      !VERSION.test(tag.slice(1)) || !tag.startsWith('v') || !COMMIT.test(catalog.commit) ||
      !Number.isSafeInteger(catalog.schema) || catalog.schema < 1 ||
      catalog.protocol !== 1 || catalog.nodeMajor !== 22 || !exact(catalog.components, COMPONENTS)) {
    throw new Error('Release catalog is incompatible.');
  }
  for (const component of COMPONENTS) {
    const entry = catalog.components[component];
    if (!exact(entry, ['version', 'asset', 'sha256', 'size']) || !VERSION.test(entry.version) ||
        entry.asset !== assetName(component) || !/^[0-9a-f]{64}$/.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > LIMIT) {
      throw new Error('Invalid component manifest: ' + component);
    }
  }
  if ('v' + catalog.components.extension.version !== tag) throw new Error('Extension version does not match catalog tag.');
  return catalog;
}

function trustedKey(pem, fingerprint) {
  const key = typeof pem === 'object' && pem?.type === 'public' ? pem : createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519' || sha(key.export({ type: 'spki', format: 'der' })) !== fingerprint) {
    throw new Error('Untrusted update key.');
  }
  return key;
}

export function verifyCatalog(envelope, tag, pem, { fingerprint = FINGERPRINT } = {}) {
  if (Buffer.byteLength(envelope) > 32 * 1024) throw new Error('Release catalog exceeds limit.');
  const { payload, signature } = JSON.parse(envelope);
  const bytes = Buffer.from(payload, 'base64');
  if (!verify(null, bytes, trustedKey(pem, fingerprint), Buffer.from(signature, 'base64'))) {
    throw new Error('Release catalog signature is invalid.');
  }
  return validateCatalog(JSON.parse(bytes), tag);
}

export async function packageComponent(component, source, out, { version, commit, schema, runtimeVersion = version } = {}) {
  if (!roots[component] || !VERSION.test(version) || !VERSION.test(runtimeVersion) ||
      !COMMIT.test(commit) || !Number.isSafeInteger(schema)) throw new Error('Invalid build inputs.');
  const files = [];
  let total = 0;
  async function collect(name) {
    if (name === 'node_modules/.bin') return;
    if (!safeName(component, name)) throw new Error('Unexpected artifact path: ' + name);
    const absolute = path.join(source, name);
    const stat = await lstat(absolute);
    if (stat.isDirectory()) {
      for (const child of (await readdir(absolute)).sort()) await collect(name + '/' + child);
      return;
    }
    if (!stat.isFile()) throw new Error('Artifact must contain regular files only.');
    total += stat.size;
    if (total > LIMIT / 2) throw new Error('Runtime bundle exceeds size limit.');
    files.push([name, (await readFile(absolute)).toString('base64')]);
  }
  for (const name of roots[component]) await collect(name);
  const meta = { component, version: runtimeVersion, release: version, commit, schema };
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, assetName(component)), gzipSync(JSON.stringify({ meta, files })), { flag: 'wx' });
}

export async function fileDigest(file) {
  const h = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    size += chunk.length;
    if (size > LIMIT) throw new Error('Update artifact exceeds size limit.');
    h.update(chunk);
  }
  return { sha256: h.digest('hex'), size };
}

function decodePackage(bytes, component, catalog) {
  const expected = catalog.components[component];
  const { meta, files } = JSON.parse(gunzipSync(bytes, { maxOutputLength: LIMIT }));
  if (!exact(meta, ['component', 'version', 'release', 'commit', 'schema']) || meta.component !== component ||
      meta.version !== expected.version || meta.release !== catalog.tag.slice(1) ||
      meta.commit !== catalog.commit || meta.schema !== catalog.schema || !Array.isArray(files) || !files.length) {
    throw new Error('Component provenance does not match the approved catalog.');
  }
  const paths = new Set();
  for (const [name, contents] of files) {
    const normalized = typeof name === 'string' && name.toLowerCase();
    if (!safeName(component, name) || paths.has(normalized) || typeof contents !== 'string') {
      throw new Error('Invalid component file list.');
    }
    paths.add(normalized);
  }
  if (!roots[component].every((root) => [...paths].some((name) => name === root || name.startsWith(root + '/')))) {
    throw new Error('Required component files missing.');
  }
  return files;
}

export async function signCatalog({ extensionRoot, out, tag, commit, schema, pem, fingerprint = FINGERPRINT }) {
  const privateKey = createPrivateKey(pem);
  trustedKey(createPublicKey(privateKey), fingerprint);
  const version = tag.slice(1);
  if (!VERSION.test(version) || !tag.startsWith('v') || !COMMIT.test(commit)) throw new Error('Invalid release tag or source commit.');
  const provenance = JSON.parse(await readFile(path.join(extensionRoot, 'PROVENANCE.json'), 'utf8'));
  if (provenance.commit !== commit || provenance.version !== version) throw new Error('Extension artifact is from another source commit.');
  const extension = signRelease(extensionRoot, version, pem);
  const catalog = { format: 1, repository: REPO, tag, commit, schema, protocol: 1, nodeMajor: 22, components: {} };
  for (const component of COMPONENTS) {
    const asset = assetName(component);
    if (component === 'extension') {
      catalog.components[component] = { version, asset, sha256: sha(extension), size: Buffer.byteLength(extension) };
      continue;
    }
    const bytes = await readFile(path.join(out, asset));
    const { meta } = JSON.parse(gunzipSync(bytes, { maxOutputLength: LIMIT }));
    catalog.components[component] = { version: meta.version, asset, ...await fileDigest(path.join(out, asset)) };
    decodePackage(bytes, component, catalog);
  }
  validateCatalog(catalog, tag);
  const payload = Buffer.from(JSON.stringify(catalog));
  await writeFile(path.join(out, assetName('extension')), extension, { flag: 'wx' });
  await writeFile(path.join(out, CATALOG_ASSET), JSON.stringify({
    payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64'),
  }), { flag: 'wx' });
}

export async function stageComponent({ root, cache, catalog, component, file, pem }) {
  const entry = catalog.components[component];
  const actual = await fileDigest(file);
  if (actual.sha256 !== entry.sha256 || actual.size !== entry.size) throw new Error('Artifact hash or length differs from the signed catalog.');
  const bytes = await readFile(file);
  if (sha(bytes) !== entry.sha256) throw new Error('Artifact changed after verification.');
  if (component === 'extension') {
    return stageSignedRelease(root, entry.version, bytes.toString('utf8'), pem);
  }
  const files = decodePackage(bytes, component, catalog);
  const base = path.join(cache, 'packages', component);
  const dest = path.join(base, entry.sha256);
  await mkdir(base, { recursive: true });
  const tmp = await mkdtemp(path.join(base, '.stage-'));
  try {
    for (const [name, content] of files) {
      const filename = path.join(tmp, name);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, Buffer.from(content, 'base64'), { flag: 'wx' });
    }
    let renamed = false, lastError;
    for (let attempt = 0; attempt < 5 && !renamed; attempt++) {
      try { await rename(tmp, dest); renamed = true; }
      catch (error) {
        if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) break;
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }
    if (!renamed && !(await lstat(dest).catch(() => null))?.isDirectory()) throw lastError || new Error('Staged component was not placed.');
    const expected = new Set(files.map(([name]) => name));
    async function checkTree(dir, prefix = '') {
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const name = prefix + item.name;
        if (item.isDirectory()) await checkTree(path.join(dir, item.name), name + '/');
        else if (!item.isFile() || !expected.delete(name)) throw new Error('Unexpected file in staged component.');
      }
    }
    if (!(await lstat(dest)).isDirectory()) throw new Error('Staged component is not a managed directory.');
    await checkTree(dest);
    if (expected.size) throw new Error('Staged component is missing files.');
    for (const [name, content] of files) {
      if (!(await readFile(path.join(dest, name))).equals(Buffer.from(content, 'base64'))) {
        throw new Error('Previously staged files were modified.');
      }
    }
    return dest;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function github(args) {
  // Large release packages can take several minutes on slow links; API calls stay bounded.
  const download = args[0] === 'release' && args[1] === 'download';
  const result = await run('gh', args, { windowsHide: true, timeout: download ? 15 * 60_000 : 120_000, maxBuffer: 128 * 1024 });
  return result.stdout;
}

export async function latestApproved({ downloadDir, pem, request = github, fingerprint }) {
  const tags = JSON.parse(await request(['release', 'list', '--repo', REPO, '--exclude-drafts',
    '--exclude-pre-releases', '--limit', '20', '--json', 'tagName']));
  const versions = tags.map(({ tagName }) => tagName).filter((tag) => /^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(tag))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const tag of versions) {
    const { assets, isDraft, isPrerelease } = JSON.parse(await request(['release', 'view', tag, '--repo', REPO,
      '--json', 'assets,isDraft,isPrerelease']));
    if (isDraft || isPrerelease || !assets.some(({ name }) => name === CATALOG_ASSET)) continue;
    await downloadAsset(tag, CATALOG_ASSET, downloadDir, request);
    return verifyCatalog(await readFile(path.join(downloadDir, CATALOG_ASSET), 'utf8'), tag, pem, { fingerprint });
  }
  return null;
}

export async function downloadAsset(tag, asset, destination, request = github) {
  if (!/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(tag) ||
      ![CATALOG_ASSET, ...COMPONENTS.map(assetName)].includes(asset)) throw new Error('Invalid update download.');
  await request(['release', 'download', tag, '--repo', REPO, '--pattern', asset, '--dir', destination]);
}
