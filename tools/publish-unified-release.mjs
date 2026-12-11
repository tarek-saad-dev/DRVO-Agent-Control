// Run from a separately provisioned, trusted signer checkout, never from a downloaded artifact.
import { createPublicKey } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO, VERSION, COMMIT, COMPONENTS, CATALOG_ASSET, github, signCatalog, verifyCatalog, stageComponent, fileDigest } from './update-release.mjs';
import { verifyAutoContinuePolicy } from './verify-auto-continue-policy.mjs';

const exec = promisify(execFile);
const BUILD = 'build-runtime-artifacts.yml';
const CHECK = 'clean-build.yml';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = [CATALOG_ASSET, ...COMPONENTS.map(c => c === 'extension' ? 'drvo-extension.signed.json' : 'drvo-' + c + '.json.gz')];
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const api = async (request, endpoint, ...args) => JSON.parse(await request(['api', 'repos/' + REPO + endpoint, ...args]));
const decode = o => JSON.parse(Buffer.from(o.content, 'base64').toString('utf8'));

export function selectRun(runs, commit) {
  const relevant = runs.filter(r => r.head_sha === commit && r.head_branch === 'main' && r.event === 'push' &&
    r.head_repository?.full_name === REPO).sort((a, b) => b.id - a.id);
  const run = relevant[0];
  assert(run?.status === 'completed' && run.conclusion === 'success', 'Latest main push workflow has not succeeded.');
  assert(Number.isSafeInteger(run.id) && run.id > 0, 'Invalid workflow run ID.');
  return run.id;
}
export function verifyDraft(draft, tag, commit, expected) {
  assert(draft?.tag_name === tag && draft.draft === true && draft.prerelease === false &&
    draft.target_commitish === commit && Number.isSafeInteger(draft.id), 'Release draft does not match approved commit.');
  assert(Array.isArray(draft.assets) && draft.assets.length === expected.length, 'Incomplete or unexpected release assets.');
  const byName = new Map(draft.assets.map(a => [a.name, a]));
  for (const entry of expected) {
    const a = byName.get(entry.name);
    assert(a?.state === 'uploaded' && a.size === entry.size && a.digest === 'sha256:' + entry.sha256,
      'Remote asset digest or size mismatch: ' + entry.name);
  }
}

async function requireProtectedMain(request, main) {
  assert(main.protected === true, 'Automatic signing requires protected main.');
  const protection = await api(request, '/branches/main/protection');
  assert(protection.enforce_admins?.enabled === true &&
    protection.required_pull_request_reviews?.required_approving_review_count >= 1 &&
    protection.required_pull_request_reviews?.dismiss_stale_reviews === true &&
    protection.required_status_checks?.strict === true &&
    protection.allow_force_pushes?.enabled === false &&
    protection.allow_deletions?.enabled === false,
    'Automatic signing requires enforced reviewed main and strict status checks.');
}

async function inspect(request, approvedCommit) {
  const main = await api(request, '/branches/main');
  const head = main.commit?.sha;
  assert(COMMIT.test(head ?? ''), 'Cannot resolve main.');
  // Automatic release selection requires protected main. An exact, independently approved
  // commit is an explicit alternative for repositories without enforceable protection.
  if (!approvedCommit) await requireProtectedMain(request, main);
  const runs = (await api(request, '/actions/workflows/' + BUILD + '/runs?branch=main&event=push&per_page=10' + (approvedCommit ? '&head_sha=' + approvedCommit : ''))).workflow_runs;
  assert(Array.isArray(runs), 'Cannot resolve build runs.');
  const commit = approvedCommit || runs[0]?.head_sha;
  assert(COMMIT.test(commit ?? ''), 'No approved candidate commit.');
  if (commit !== head) {
    const comparison = await api(request, '/compare/' + commit + '...' + head);
    assert(comparison.status === 'ahead' || comparison.status === 'identical', 'Candidate is not in main history.');
  }
  const manifest = decode(await api(request, '/contents/manifest.json?ref=' + commit));
  const current = decode(await api(request, '/contents/manifest.json?ref=' + head));
  const version = manifest.version;
  assert(VERSION.test(version ?? '') && version === current.version, 'Candidate version is not current on main.');
  const tag = 'v' + version;
  const tags = await api(request, '/git/matching-refs/tags/' + tag);
  const existingTag = tags.find(t => t.ref === 'refs/tags/' + tag);
  if (existingTag) {
    const release = await api(request, '/releases/tags/' + tag);
    assert(existingTag.object?.type === 'commit' && existingTag.object.sha === commit &&
      release.draft === false && release.prerelease === false &&
      release.assets?.length === assets.length && assets.every(name => release.assets.some(a => a.name === name && a.state === 'uploaded')),
      'Existing tag or release requires manual review; never overwrite.');
    return { commit, version, tag, state: 'already-published' };
  }
  const buildId = selectRun(runs, commit);
  const checks = (await api(request, '/actions/workflows/' + CHECK + '/runs?head_sha=' + commit + '&event=push&per_page=10')).workflow_runs;
  selectRun(checks, commit);
  const migrations = await api(request, '/contents/backend/migrations?ref=' + commit);
  const schema = Math.max(...migrations.filter(f => /^\d{3}_.*\.sql$/.test(f.name)).map(f => Number(f.name.slice(0, 3))));
  assert(Number.isSafeInteger(schema) && schema >= 1, 'Invalid database schema.');
  const existing = JSON.parse(await request(['release','list','--repo',REPO,'--limit','100','--json','tagName']));
  assert(!existing.some(r => r.tagName === tag), 'Release already exists; inspect it rather than retry.');
  const built = await api(request, '/actions/runs/' + buildId + '/artifacts?per_page=100');
  const names = ['drvo-platform-neutral', 'drvo-windows-backend'];
  assert(built.total_count === names.length && built.artifacts?.length === names.length &&
    names.every(name => built.artifacts.some(a => a.name === name && a.expired === false &&
      a.workflow_run?.head_sha === commit && a.workflow_run?.head_branch === 'main' &&
      a.workflow_run?.id === buildId)), 'Build artifacts are incomplete, expired or from another commit.');
  return { commit, version, tag, schema, buildId, names };
}

// Only artifact downloads get a longer timeout and retry. Never retry a publication.
async function publisherRequest(args) {
  if (args[0] !== 'run' || args[1] !== 'download') return github(args);
  const result = await exec('gh', args, { windowsHide: true, timeout: 600_000, maxBuffer: 128 * 1024 });
  return result.stdout;
}
export async function downloadBuildArtifact({ request, buildId, name, dir }) {
  const args = ['run','download',String(buildId),'--repo',REPO,'--name',name,'--dir',dir];
  for (let attempt = 1; attempt <= 2; attempt++) {
    // dir is a fresh child of the publisher's own temporary directory.
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    try {
      await request(args);
      return;
    } catch (error) {
      const reason = error.killed ? 'timeout or terminated' :
        Number.isInteger(error.code) ? 'exit ' + error.code :
        error.code === 'ENOENT' ? 'GitHub CLI not found' : 'download failed';
      if (attempt === 2 || error.code === 'ENOENT') {
        throw new Error('Artifact ' + name + ': ' + reason + ' (attempt ' + attempt + '). Run gh run download directly for network/CLI diagnostics.');
      }
    }
  }
}

export async function publishUnified({ approvedCommit, keyFile, request = publisherRequest, signerRoot = ROOT, publish = false, authorizeCandidate = async () => {} }) {
  if (approvedCommit) assert(COMMIT.test(approvedCommit), 'Use an exact 40-character commit SHA.');
  const candidate = await inspect(request, approvedCommit);
  if (candidate.state === 'already-published') return candidate;
  await authorizeCandidate(candidate);
  if (!publish) return { ...candidate, state: 'ready-to-sign' };
  assert(typeof keyFile === 'string' && path.isAbsolute(keyFile), 'Use an absolute private key path outside the repository.');
  const keyPath = path.relative(signerRoot, keyFile);
  assert(keyPath.startsWith('..' + path.sep) || path.isAbsolute(keyPath), 'Private key must be outside the signer checkout.');
  const tmp = await mkdtemp(path.join(tmpdir(), 'drvo-publisher-'));
  try {
    const neutral = path.join(tmp, 'neutral');
    const windows = path.join(tmp, 'windows');
    const out = path.join(tmp, 'out');
    await mkdir(out);
    for (const [name, dir] of [[candidate.names[0], neutral], [candidate.names[1], windows]]) {
      await downloadBuildArtifact({ request, buildId: candidate.buildId, name, dir });
    }
    const extensionRoot = path.join(neutral, 'unsigned-extension');
    for (const component of COMPONENTS.filter(c => c !== 'extension')) {
      const name = 'drvo-' + component + '.json.gz';
      await copyFile(path.join(component === 'windows-backend' ? windows : path.join(neutral, 'runtime-artifacts'), name), path.join(out, name));
    }
    verifyAutoContinuePolicy(signerRoot, path.join(extensionRoot, 'release', 'DRVO-Agent-Control-' + candidate.version));
    const pem = await readFile(keyFile);
    const pub = createPublicKey(pem).export({ type: 'spki', format: 'pem' });
    await signCatalog({ extensionRoot, out, tag: candidate.tag, commit: candidate.commit, schema: candidate.schema, pem });
    const catalog = verifyCatalog(await readFile(path.join(out, CATALOG_ASSET)), candidate.tag, pub);
    for (const component of COMPONENTS) {
      await stageComponent({ root: path.join(tmp,'verify'), cache: path.join(tmp,'verify-cache'), catalog, component,
        file: path.join(out, catalog.components[component].asset), pem: pub });
    }
    const expected = await Promise.all(assets.map(async name => ({ name, ...await fileDigest(path.join(out, name)) })));
    const again = await inspect(request, approvedCommit);
    assert(!again.state && again.commit === candidate.commit && again.buildId === candidate.buildId, 'Candidate changed before publication.');
    await authorizeCandidate(candidate);
    await request(['release','create',candidate.tag,...assets.map(a => path.join(out,a)), '--repo',REPO,
      '--target',candidate.commit,'--draft','--title','DRVO Agent Control ' + candidate.tag,'--generate-notes']);
    // Only a verified complete draft may be made visible. A failed/uncertain upload remains a draft;
    // it is not overwritten, deleted, or retried automatically.
    const query = '.[] | select(.tag_name == "' + candidate.tag + '") | {id,tag_name,draft,prerelease,target_commitish,assets:[.assets[]|{name,state,size,digest}]}';
    const draft = await api(request, '/releases?per_page=100','--paginate','--jq',query);
    verifyDraft(draft, candidate.tag, candidate.commit, expected);
    const head = await api(request, '/branches/main');
    if (!approvedCommit) await requireProtectedMain(request, head);
    const current = decode(await api(request, '/contents/manifest.json?ref=' + head.commit.sha));
    assert(current.version === candidate.version, 'New version appeared; draft left unpublished.');
    if (head.commit.sha !== candidate.commit) {
      const cmp = await api(request, '/compare/' + candidate.commit + '...' + head.commit.sha);
      assert(cmp.status === 'ahead' || cmp.status === 'identical', 'Candidate no longer in main history.');
    }
    await authorizeCandidate(candidate);
    await request(['release','edit',candidate.tag,'--repo',REPO,'--draft=false']);
    const released = await api(request, '/releases/tags/' + candidate.tag);
    assert(released.draft === false && released.prerelease === false && released.id === draft.id, 'Publication outcome uncertain; inspect release.');
    const ref = await api(request, '/git/ref/tags/' + candidate.tag);
    assert(ref.object?.type === 'commit' && ref.object.sha === candidate.commit, 'Published tag does not match approved commit.');
    return { ...candidate, state: 'published' };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [mode, selection, commit, key, extra] = process.argv.slice(2);
    const auto = selection === '--auto';
    assert(['check','publish'].includes(mode) && (auto || selection === '--commit') && !extra &&
      (auto ? (mode === 'check' ? !commit : !!commit && !key) : COMMIT.test(commit ?? '') && (mode === 'check' ? !key : !!key)),
      'Usage: publish-unified-release.mjs check|publish --auto [keyPath] OR check|publish --commit SHA [keyPath]');
    const result = await publishUnified({ approvedCommit: auto ? undefined : commit, keyFile: auto ? commit : key, publish: mode === 'publish' });
    console.log(JSON.stringify(result));
  } catch (error) {
    // Do not print subprocess output, credentials, or key material.
    console.error(error.code ? 'Publisher command failed (' + error.code + '); inspect local authorized diagnostics.' : error.message);
    process.exitCode = 1;
  }
}
