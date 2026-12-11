import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { selectRun, verifyDraft, publishUnified, downloadBuildArtifact } from '../../tools/publish-unified-release.mjs';
import { REPO } from '../../tools/update-release.mjs';

const commit = 'a'.repeat(40);
const run = { id: 10, head_sha: commit, head_branch: 'main', event: 'push',
  head_repository: { full_name: REPO }, status: 'completed', conclusion: 'success' };

test('publisher accepts only latest successful push for exact main commit', () => {
  assert.equal(selectRun([run], commit), 10);
  assert.throws(() => selectRun([{ ...run, head_sha: 'b'.repeat(40) }], commit), /not succeeded/);
  assert.throws(() => selectRun([{ ...run, head_repository: { full_name: 'other/repo' } }], commit), /not succeeded/);
  assert.throws(() => selectRun([{ ...run, event: 'pull_request' }], commit), /not succeeded/);
  assert.throws(() => selectRun([run, { ...run, id: 11, status: 'in_progress', conclusion: null }], commit), /not succeeded/);
});
test('draft requires all matching remote hashes, commit and unpublished state', () => {
  const expected = [{ name: 'drvo-update.signed.json', size: 20, sha256: 'b'.repeat(64) }];
  const draft = { id: 1, tag_name: 'v0.4.5', draft: true, prerelease: false, target_commitish: commit,
    assets: [{ name: expected[0].name, size: 20, state: 'uploaded', digest: 'sha256:' + expected[0].sha256 }] };
  verifyDraft(draft, 'v0.4.5', commit, expected);
  assert.throws(() => verifyDraft({ ...draft, draft: false }, 'v0.4.5', commit, expected), /approved commit/);
  assert.throws(() => verifyDraft({ ...draft, assets: [] }, 'v0.4.5', commit, expected), /Incomplete/);
  assert.throws(() => verifyDraft({ ...draft, assets: [{ ...draft.assets[0], digest: null }] }, 'v0.4.5', commit, expected), /digest/);
});
test('automatic mode fails closed before downloading artifacts or reading keys on unprotected main', async () => {
  let calls = 0;
  await assert.rejects(publishUnified({ publish: true, keyFile: '/never-read', request: async args => {
    calls++;
    assert.deepEqual(args, ['api', 'repos/' + REPO + '/branches/main']);
    return JSON.stringify({ protected: false, commit: { sha: commit } });
  } }), /protected main/);
  assert.equal(calls, 1);
});
test('explicit exact-commit preflight is read-only and checks both CI runs and artifacts', async () => {
  const responses = new Map([
    ['/branches/main', { protected: false, commit: { sha: commit } }],
    ['/actions/workflows/build-runtime-artifacts.yml/runs?branch=main&event=push&per_page=10&head_sha=' + commit, { workflow_runs: [run] }],
    ['/contents/manifest.json?ref=' + commit, { content: Buffer.from('{"version":"0.4.5"}').toString('base64') }],
    ['/actions/workflows/clean-build.yml/runs?head_sha=' + commit + '&event=push&per_page=10', { workflow_runs: [run] }],
    ['/contents/backend/migrations?ref=' + commit, [{ name: '006_test.sql' }]],
    ['/git/matching-refs/tags/v0.4.5', []],
    ['/actions/runs/10/artifacts?per_page=100', { total_count: 2, artifacts: ['drvo-platform-neutral', 'drvo-windows-backend'].map(name => ({
      name, expired: false, workflow_run: { id: 10, head_sha: commit, head_branch: 'main' }
    })) }]
  ]);
  const request = async args => {
    if (args[0] === 'release') { assert.equal(args[1], 'list'); return '[]'; }
    assert.equal(args[0], 'api');
    const response = responses.get(args[1].slice(('repos/' + REPO).length));
    assert.notEqual(response, undefined);
    return JSON.stringify(response);
  };
  const result = await publishUnified({ approvedCommit: commit, request });
  assert.equal(result.state, 'ready-to-sign');
  assert.equal(result.schema, 6);
  assert.equal(result.buildId, 10);
  responses.set('/actions/workflows/clean-build.yml/runs?head_sha=' + commit + '&event=push&per_page=10',
    { workflow_runs: [{ ...run, conclusion: 'failure' }] });
  await assert.rejects(publishUnified({ approvedCommit: commit, request }), /not succeeded/);
});

test('failed download is retried once in a clean temporary directory', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'drvo-download-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'artifact');
  let calls = 0;
  await downloadBuildArtifact({ buildId: 10, name: 'drvo-windows-backend', dir, request: async args => {
    calls++;
    assert.deepEqual(await readdir(dir), []);
    assert.equal(args[args.length - 1], dir);
    await writeFile(path.join(dir, 'partial'), 'fixture');
    if (calls === 1) throw Object.assign(new Error('timeout'), { killed: true });
  } });
  assert.equal(calls, 2);
});
test('download failure stops after two attempts without publishing', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'drvo-download-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  await assert.rejects(downloadBuildArtifact({ buildId: 10, name: 'drvo-windows-backend',
    dir: path.join(root,'artifact'), request: async () => {
      calls++;
      throw Object.assign(new Error('private diagnostic'), { code: 1 });
    } }), /Artifact drvo-windows-backend: exit 1 \(attempt 2\)/);
  assert.equal(calls, 2);
});
