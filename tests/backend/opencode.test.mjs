import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createOpenCodeJobs, DEFAULT_OPENCODE_MODEL } = require('../../backend/dist/opencode.js');
const { createKiloJobs, DEFAULT_KILO_MODEL } = require('../../backend/dist/kilo.js');
const { createClaudeJobs, DEFAULT_CLAUDE_MODEL } = require('../../backend/dist/claude.js');
const { createCliJobs } = require('../../backend/dist/cli-jobs.js');
const { allowed } = require('../../backend/dist/auth.js');

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';
const ID4 = '44444444-4444-4444-8444-444444444444';
const ID5 = '55555555-5555-4555-8555-555555555555';
const ID6 = '66666666-6666-4666-8666-666666666666';

class FakeStdin extends EventEmitter {
  end(data) { this.data = String(data); this.ended = true; this.emit('end'); return this; }
}
function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new FakeStdin();
  child.stdout = new PassThroughLike();
  child.stderr = new PassThroughLike();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}
function PassThroughLike() { return new EventEmitter(); }
function spawner(handler) {
  const calls = [];
  const spawnProcess = (command, args, opts) => {
    const child = fakeChild(1000 + calls.length + 1);
    const entry = { command, args, opts, child, prompt: null };
    calls.push(entry);
    child.stdin.on('end', () => { entry.prompt = child.stdin.data; handler(entry); });
    return child;
  };
  return { calls, spawnProcess };
}
const line = (event) => JSON.stringify(event) + '\n';
async function tempDir() { return mkdtemp(path.join(tmpdir(), 'drvo-opencode-')); }

test('allowed ext routes include only the native OpenCode, Kilo and Claude job endpoints', () => {
  for (const provider of ['opencode', 'kilo', 'claude']) {
    assert.equal(allowed('ext', 'POST', `/${provider}/jobs`), true);
    assert.equal(allowed('ext', 'POST', `/${provider}/pick-directory`), true);
    assert.equal(allowed('ext', 'POST', `/${provider}/worktrees/cleanup`), true);
    assert.equal(allowed('ext', 'GET', `/${provider}/jobs/` + ID1), true);
    assert.equal(allowed('ext', 'POST', `/${provider}/jobs/` + ID1 + '/cancel'), true);
    assert.equal(allowed('ext', 'GET', `/${provider}/jobs`), false);
    assert.equal(allowed('ext', 'DELETE', `/${provider}/jobs/` + ID1), false);
    assert.equal(allowed('ext', 'POST', `/${provider}/jobs/` + ID1), false);
    assert.equal(allowed('ext', 'POST', `/${provider}/jobs/` + ID1 + '/other'), false);
    // The unpaired UI token can never start or inspect local CLI jobs.
    assert.equal(allowed('ui', 'POST', `/${provider}/jobs`), false);
    assert.equal(allowed('ui', 'POST', `/${provider}/pick-directory`), false);
    assert.equal(allowed('ui', 'POST', `/${provider}/worktrees/cleanup`), false);
    assert.equal(allowed('ui', 'GET', `/${provider}/jobs/` + ID1), false);
    assert.equal(allowed('ui', 'POST', `/${provider}/jobs/` + ID1 + '/cancel'), false);
  }
});

test('parses JSON events into the complete reply, session id, tokens and cost and persists them', async () => {
  const dir = await tempDir();
  try {
    const { calls, spawnProcess } = spawner(({ child }) => {
      const events = [
        line({ type: 'step_start', sessionID: 'ses_test_1', part: { type: 'step-start' } }),
        'not json preamble\n',
        line({ type: 'text', sessionID: 'ses_test_1', part: { type: 'text', text: 'Complete reply:\n' } }),
        line({ type: 'text', sessionID: 'ses_test_1', part: { type: 'text', text: '```js\nreturn 1;\n```' } }),
        line({ type: 'step_finish', sessionID: 'ses_test_1', part: { type: 'step-finish', reason: 'stop', cost: 0.0015,
          tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 3, write: 2 } } } }),
      ];
      queueMicrotask(() => {
        // Split an event across stdout chunks to exercise the line buffer.
        child.stdout.emit('data', Buffer.from(events.slice(0, 3).join('')));
        child.stdout.emit('data', Buffer.from(events.slice(3).join('')));
        child.emit('close', 0, null);
      });
    });
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    const prompt = 'Reply with complete output.';
    const started = jobs.start({ attemptId: ID1, prompt });
    assert.equal(started.status, 'running');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'opencode');
    assert.deepEqual(calls[0].args, ['run', '--format', 'json', '--model', DEFAULT_OPENCODE_MODEL]);
    assert.equal(calls[0].prompt, prompt);
    assert.equal(calls[0].opts.cwd, jobs.workspace);

    const done = await jobs.wait(ID1, 500);
    assert.equal(done.status, 'completed');
    assert.equal(done.reply, 'Complete reply:\n```js\nreturn 1;\n```');
    assert.equal(done.sessionId, 'ses_test_1');
    assert.deepEqual(done.tokens, { input: 10, output: 4, reasoning: 1, cache: { read: 3, write: 2 }, total: 15 });
    assert.equal(done.cost, 0.0015);
    assert.equal(done.error, null);

    const raw = await readFile(path.join(jobs.jobsDir, ID1 + '.json'), 'utf8');
    assert.ok(!raw.includes(prompt), 'prompt is hashed, not stored in the durable job');
    assert.equal((await readdir(jobs.jobsDir)).length, 1);

    // Durable receipts survive a backend restart.
    const restarted = createOpenCodeJobs({ dataDir: dir, spawnProcess: () => { throw Error('must not spawn'); } });
    const loaded = restarted.get(ID1);
    assert.equal(loaded.status, 'completed');
    assert.equal(loaded.reply, done.reply);
    assert.equal(loaded.sessionId, 'ses_test_1');
    assert.equal(loaded.tokens.total, 15);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('runs in the selected project directory, resumes with --session and selects a directory', async () => {
  const dir = await tempDir(), project = await tempDir();
  try {
    let turn = 0;
    const { calls, spawnProcess } = spawner(({ child }) => {
      turn++;
      const sessionID = 'ses_two_turn';
      child.stdout.emit('data', Buffer.from(
        line({ type: 'step_start', sessionID, part: { type: 'step-start' } }) +
        line({ type: 'text', sessionID, part: { type: 'text', text: 'Turn ' + turn } }) +
        line({ type: 'step_finish', sessionID, part: { type: 'finish', cost: 0.001, tokens: { input: 2, output: 1 } } })));
      child.emit('close', 0, null);
    });
    let pickedStart = undefined;
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess, pickDirectory: async start => { pickedStart = start; return project; } });
    const first = jobs.start({ attemptId: ID1, prompt: 'First task', projectDir: project });
    assert.equal(first.projectDir, project);
    assert.equal(calls[0].opts.cwd, project);
    assert.deepEqual(calls[0].args, ['run', '--format', 'json', '--model', DEFAULT_OPENCODE_MODEL]);
    const doneFirst = await jobs.wait(ID1, 500);
    assert.equal(doneFirst.status, 'completed');
    assert.equal(doneFirst.reply, 'Turn 1');
    assert.equal(doneFirst.sessionId, 'ses_two_turn');

    jobs.start({ attemptId: ID2, prompt: 'Second task', projectDir: project, sessionId: doneFirst.sessionId });
    assert.equal(calls[1].opts.cwd, project);
    assert.deepEqual(calls[1].args, ['run', '--format', 'json', '--model', DEFAULT_OPENCODE_MODEL, '--session', 'ses_two_turn']);
    const doneSecond = await jobs.wait(ID2, 500);
    assert.equal(doneSecond.reply, 'Turn 2');
    assert.equal(doneSecond.requestedSessionId, 'ses_two_turn');
    assert.equal(doneSecond.sessionId, 'ses_two_turn');
    const persisted = JSON.parse(await readFile(path.join(jobs.jobsDir, ID2 + '.json'), 'utf8'));
    assert.equal(persisted.requestedSessionId, 'ses_two_turn');
    assert.equal(persisted.sessionId, 'ses_two_turn');

    assert.throws(() => jobs.start({ attemptId: ID2, prompt: 'Second task', projectDir: project }), /opencode-job-conflict/);
    assert.throws(() => jobs.start({ attemptId: ID3, prompt: 'Bad dir', projectDir: path.join(project, 'missing') }), /invalid-opencode-job/);
    assert.throws(() => jobs.start({ attemptId: ID3, prompt: 'Bad dir', projectDir: 'relative-dir' }), /invalid-opencode-job/);
    assert.throws(() => jobs.start({ attemptId: ID3, prompt: 'Bad session', projectDir: project, sessionId: 'bad session' }), /invalid-opencode-job/);
    const unavailable = jobs.start({ attemptId: ID3, prompt: 'Worker without git', projectDir: project, workerId: 'w1' });
    assert.equal(unavailable.status, 'failed');
    assert.equal(unavailable.error, 'opencode-worktree-unavailable');

    assert.deepEqual(await jobs.pickDirectory(project), { cancelled: false, path: project });
    assert.equal(pickedStart, project);
    const cancelled = createOpenCodeJobs({ dataDir: dir, pickDirectory: async () => null });
    assert.deepEqual(await cancelled.pickDirectory(), { cancelled: true, path: null });
    const invalid = createOpenCodeJobs({ dataDir: dir, pickDirectory: async () => path.join(project, 'missing') });
    await assert.rejects(() => invalid.pickDirectory(), /invalid-opencode-project-dir/);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(project, { recursive: true, force: true }); }
});

test('parallel jobs run independently and duplicate attempts never spawn again', async () => {
  const dir = await tempDir(), projectA = await tempDir(), projectB = await tempDir();
  try {
    const { calls, spawnProcess } = spawner(() => { /* complete explicitly below */ });
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    const a = jobs.start({ attemptId: ID1, prompt: 'Task A', projectDir: projectA });
    const b = jobs.start({ attemptId: ID2, prompt: 'Task B', projectDir: projectB });
    assert.equal(a.status, 'running');
    assert.equal(b.status, 'running');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].opts.cwd, projectA);
    assert.equal(calls[1].opts.cwd, projectB);
    // Same idempotency key and identical prompt returns the same running job; no second spawn.
    const duplicate = jobs.start({ attemptId: ID1, prompt: 'Task A', projectDir: projectA });
    assert.equal(duplicate.id, ID1);
    assert.equal(duplicate.status, 'running');
    assert.equal(calls.length, 2);
    assert.throws(() => jobs.start({ attemptId: ID1, prompt: 'Changed prompt', projectDir: projectA }), /opencode-job-conflict/);
    assert.throws(() => jobs.start({ attemptId: ID1, prompt: 'Task A', projectDir: projectB }), /opencode-job-conflict/);
    assert.throws(() => jobs.start({ attemptId: 'not-a-uuid', prompt: 'x' }), /invalid-opencode-job/);
    assert.throws(() => jobs.start({ attemptId: ID3, prompt: '   ' }), /invalid-opencode-job/);
    assert.throws(() => jobs.start({ attemptId: ID3, prompt: 'x', model: 'bad model' }), /invalid-opencode-job/);
    assert.throws(() => jobs.start({ attemptId: ID3, prompt: 'x', extra: true }), /invalid-opencode-job/);
    assert.equal(calls.length, 2);

    // Complete B first while A keeps running.
    calls[1].child.stdout.emit('data', Buffer.from(
      line({ type: 'text', sessionID: 'ses_b', part: { type: 'text', text: 'B complete' } }) +
      line({ type: 'step_finish', sessionID: 'ses_b', part: { type: 'finish', cost: 0, tokens: { input: 2, output: 1 } } })));
    calls[1].child.emit('close', 0, null);
    const doneB = await jobs.wait(ID2, 200);
    assert.equal(doneB.status, 'completed');
    assert.equal(doneB.reply, 'B complete');
    assert.equal(jobs.get(ID1).status, 'running');

    calls[0].child.stdout.emit('data', Buffer.from(
      line({ type: 'text', sessionID: 'ses_a', part: { type: 'text', text: 'A complete' } })));
    calls[0].child.emit('close', 0, null);
    const doneA = await jobs.wait(ID1, 200);
    assert.equal(doneA.reply, 'A complete');
    assert.equal(doneA.sessionId, 'ses_a');
    assert.equal(calls.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(projectA, { recursive: true, force: true });
    await rm(projectB, { recursive: true, force: true });
  }
});

test('each worker keeps one stable worktree and branch across tasks and restarts and preserves its work', async () => {
  const dir = await tempDir(), repo = await tempDir(), other = await tempDir();
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
  const gitOut = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'DRVO Test');
    await writeFile(path.join(repo, 'README.md'), 'fixture\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-q', '-m', 'init');
    let turn = 0;
    const { calls, spawnProcess } = spawner(({ child }) => {
      turn++;
      child.stdout.emit('data', Buffer.from(
        line({ type: 'text', sessionID: 'ses_worker_one', part: { type: 'text', text: 'Reply ' + turn } }) +
        line({ type: 'step_finish', sessionID: 'ses_worker_one', part: { type: 'finish', cost: 0, tokens: { input: 1, output: 1 } } })));
      child.emit('close', 0, null);
    });
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    const worktree = path.join(jobs.worktreesRoot, 'worker-1');
    const branch = 'drvo/worker-worker-1';
    jobs.start({ attemptId: ID1, prompt: 'First task', projectDir: repo, workerId: 'worker-1' });
    assert.equal(calls[0].opts.cwd, worktree);
    assert.equal(jobs.get(ID1).workDir, worktree);
    assert.equal(jobs.get(ID1).branch, branch);
    assert.equal(gitOut(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
    const first = await jobs.wait(ID1, 500);
    assert.equal(first.status, 'completed');
    assert.equal(first.reply, 'Reply 1');
    assert.equal(existsSync(worktree), true, 'worker worktree is kept after completion');

    // Dirty files and an unpublished commit in the worker worktree must survive.
    await writeFile(path.join(worktree, 'dirty.txt'), 'uncommitted\n');
    await writeFile(path.join(worktree, 'README.md'), 'changed\n');
    await writeFile(path.join(worktree, 'commit.txt'), 'unpublished\n');
    git(worktree, 'add', 'commit.txt');
    git(worktree, 'commit', '-q', '-m', 'unpublished worker commit');
    const head = gitOut(worktree, 'rev-parse', 'HEAD');

    jobs.start({ attemptId: ID2, prompt: 'Second task', projectDir: repo, workerId: 'worker-1', sessionId: first.sessionId });
    assert.equal(calls[1].opts.cwd, worktree, 'same worktree reused for the next task');
    assert.equal(calls[1].args.at(-2), '--session');
    assert.equal(calls[1].args.at(-1), 'ses_worker_one');
    const second = await jobs.wait(ID2, 500);
    assert.equal(second.status, 'completed');
    assert.equal(existsSync(path.join(worktree, 'dirty.txt')), true);
    assert.equal(gitOut(worktree, 'rev-parse', 'HEAD'), head);
    assert.equal(gitOut(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);

    // A second worker in the same project gets its own worktree and branch.
    jobs.start({ attemptId: ID3, prompt: 'Other worker', projectDir: repo, workerId: 'worker-2' });
    const otherTree = path.join(jobs.worktreesRoot, 'worker-2');
    assert.equal(calls[2].opts.cwd, otherTree);
    assert.notEqual(otherTree, worktree);
    assert.equal(jobs.get(ID3).branch, 'drvo/worker-worker-2');
    await jobs.wait(ID3, 500);

    // A backend restart still reuses the same worker worktree and preserves its work.
    const restarted = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    restarted.start({ attemptId: ID4, prompt: 'After restart', projectDir: repo, workerId: 'worker-1' });
    assert.equal(calls[3].opts.cwd, worktree);
    assert.equal(existsSync(path.join(worktree, 'dirty.txt')), true);
    assert.equal(gitOut(worktree, 'rev-parse', 'HEAD'), head);
    const afterRestart = await restarted.wait(ID4, 500);
    assert.equal(afterRestart.status, 'completed');
    assert.equal(gitOut(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
    assert.equal(existsSync(path.join(worktree, 'commit.txt')), true);
    restarted.shutdown();
    assert.equal(existsSync(path.join(worktree, 'dirty.txt')), true, 'shutdown keeps the worker worktree');

    // A worker and its sessions stay bound to one project directory.
    assert.throws(() => restarted.start({ attemptId: ID5, prompt: 'Wrong project', projectDir: other, workerId: 'worker-1' }), /opencode-worker-project-mismatch/);
    assert.throws(() => restarted.start({ attemptId: ID6, prompt: 'Wrong session project', projectDir: other, sessionId: 'ses_worker_one' }), /opencode-session-project-mismatch/);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(repo, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); }
});

test('rate-limit errors fail explicitly without retrying or falling back to another model', async () => {
  const dir = await tempDir(), project = await tempDir();
  try {
    const { calls, spawnProcess } = spawner(({ child }) => {
      child.stdout.emit('data', Buffer.from(
        line({ type: 'step_start', sessionID: 'ses_rl', part: { type: 'step-start' } }) +
        line({ type: 'error', sessionID: 'ses_rl', error: { name: 'APIError', data: { message: 'Rate limit exceeded (429)' } } }) +
        line({ type: 'text', part: { type: 'text', text: 'must not be returned' } })));
    });
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    jobs.start({ attemptId: ID1, prompt: 'Rate limited', projectDir: project, model: DEFAULT_OPENCODE_MODEL });
    const failed = await jobs.wait(ID1, 300);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'opencode-rate-limited');
    assert.equal(failed.reply, null);
    assert.equal(failed.sessionId, 'ses_rl');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ['run', '--format', 'json', '--model', DEFAULT_OPENCODE_MODEL]);
    const again = jobs.start({ attemptId: ID1, prompt: 'Rate limited', projectDir: project, model: DEFAULT_OPENCODE_MODEL });
    assert.equal(again.status, 'failed');
    assert.equal(again.error, 'opencode-rate-limited');
    assert.equal(calls.length, 1, 'rate-limited attempt is never retried or switched to a paid model');
    const persisted = JSON.parse(await readFile(path.join(jobs.jobsDir, ID1 + '.json'), 'utf8'));
    assert.equal(persisted.status, 'failed');
    assert.equal(persisted.error, 'opencode-rate-limited');

    const stderrCase = spawner(({ child }) => {
      child.stderr.emit('data', Buffer.from('Error: 429 Too Many Requests'));
      child.emit('close', 1, null);
    });
    const other = createOpenCodeJobs({ dataDir: dir, spawnProcess: stderrCase.spawnProcess });
    other.start({ attemptId: ID2, prompt: 'Rate limited on stderr', projectDir: project });
    const failedStderr = await other.wait(ID2, 300);
    assert.equal(failedStderr.status, 'failed');
    assert.equal(failedStderr.error, 'opencode-rate-limited');
    assert.equal(stderrCase.calls.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(project, { recursive: true, force: true }); }
});

test('cancel terminates the CLI job and a terminal cancellation is never retried', async () => {
  const dir = await tempDir();
  try {
    const { calls, spawnProcess } = spawner(() => { /* still running */ });
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    jobs.start({ attemptId: ID1, prompt: 'Long task' });
    assert.equal(calls.length, 1);
    const cancelled = jobs.cancel(ID1);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.error, 'cancelled');
    assert.equal(calls[0].child.killed, true);
    assert.equal((await jobs.wait(ID1, 100)).status, 'cancelled');
    const again = jobs.start({ attemptId: ID1, prompt: 'Long task' });
    assert.equal(again.status, 'cancelled');
    assert.equal(calls.length, 1, 'cancelled attempt is never respawned');
    assert.equal(jobs.cancel(ID2), null);
    // A late close event cannot overwrite the terminal cancellation.
    calls[0].child.emit('close', 0, null);
    assert.equal(jobs.get(ID1).status, 'cancelled');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('failed jobs are terminal, never retried automatically and empty/failed exits are explicit', async () => {
  const dir = await tempDir();
  try {
    const { calls, spawnProcess } = spawner(({ child }) => {
      child.stdout.emit('data', Buffer.from(line({ type: 'text', part: { type: 'text', text: 'partial' } })));
      child.emit('close', 2, null);
    });
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    jobs.start({ attemptId: ID1, prompt: 'Fail' });
    const failed = await jobs.wait(ID1, 200);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'opencode-exit-2');
    assert.equal(calls.length, 1);
    jobs.start({ attemptId: ID1, prompt: 'Fail' });
    assert.equal(calls.length, 1);
    const empty = createOpenCodeJobs({ dataDir: dir, spawnProcess: spawner(({ child }) => child.emit('close', 0, null)).spawnProcess });
    empty.start({ attemptId: ID2, prompt: 'Empty' });
    assert.equal((await empty.wait(ID2, 200)).error, 'opencode-empty-reply');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Kilo provider runs the kilo CLI with its free model and privacy-safe environment', async () => {
  const dir = await tempDir(), project = await tempDir();
  try {
    const git = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore', windowsHide: true });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'DRVO Test');
    await writeFile(path.join(project, 'README.md'), 'fixture\n');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'init');
    const { calls, spawnProcess } = spawner(({ child }) => {
      child.stdout.emit('data', Buffer.from(
        line({ type: 'step_start', sessionID: 'ses_kilo', part: { type: 'step-start' } }) +
        line({ type: 'text', sessionID: 'ses_kilo', part: { type: 'text', text: 'Kilo complete' } }) +
        line({ type: 'step_finish', sessionID: 'ses_kilo', part: { type: 'finish', cost: 0, tokens: { input: 5, output: 3, reasoning: 0, cache: { read: 1, write: 0 } } } })));
      child.emit('close', 0, null);
    });
    const jobs = createKiloJobs({ dataDir: dir, spawnProcess });
    jobs.start({ attemptId: ID1, prompt: 'Kilo task', projectDir: project, model: 'kilo/z-ai/glm-5.3:free', workerId: 'kilo-1' });
    assert.equal(calls[0].command, 'kilo');
    assert.deepEqual(calls[0].args, ['run', '--format', 'json', '--model', 'kilo/z-ai/glm-5.3:free']);
    assert.equal(calls[0].opts.env.KILO_TELEMETRY_LEVEL, 'off');
    assert.equal(calls[0].prompt, 'Kilo task');
    const done = await jobs.wait(ID1, 500);
    assert.equal(done.status, 'completed');
    assert.equal(done.provider, 'kilo');
    assert.equal(done.reply, 'Kilo complete');
    assert.equal(done.sessionId, 'ses_kilo');
    assert.equal(done.tokens.total, 8);
    assert.equal(done.model, 'kilo/z-ai/glm-5.3:free');
    assert.equal(done.branch, 'drvo/worker-kilo-1');

    // Default model and explicit rate-limit failure use the Kilo prefix on the same lifecycle.
    const rate = spawner(({ child }) => {
      child.stdout.emit('data', Buffer.from(line({ type: 'error', sessionID: 'ses_krate', error: { message: 'Rate limit exceeded (429)' } })));
    });
    const limited = createKiloJobs({ dataDir: dir, spawnProcess: rate.spawnProcess });
    limited.start({ attemptId: ID2, prompt: 'Rate limited', projectDir: project });
    assert.equal(rate.calls[0].command, 'kilo');
    assert.deepEqual(rate.calls[0].args, ['run', '--format', 'json', '--model', DEFAULT_KILO_MODEL]);
    const failed = await limited.wait(ID2, 300);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'kilo-rate-limited');
    assert.equal(failed.reply, null);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(project, { recursive: true, force: true }); }
});

test('Claude provider runs the claude CLI, parses stream-json events and resumes by session id', async () => {
  const dir = await tempDir(), project = await tempDir();
  try {
    const git = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore', windowsHide: true });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'DRVO Test');
    await writeFile(path.join(project, 'README.md'), 'fixture\n');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'init');
    const session = '7d2f5c3e-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
    const { calls, spawnProcess } = spawner(({ child }) => {
      child.stdout.emit('data', Buffer.from(
        line({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-4-5' }) +
        line({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: 'Working on it' }] } }) +
        line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }) +
        line({ type: 'result', subtype: 'success', is_error: false, result: 'Claude complete', session_id: session,
          total_cost_usd: 0.0042, usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } })));
      child.emit('close', 0, null);
    });
    const jobs = createClaudeJobs({ dataDir: dir, spawnProcess });
    jobs.start({ attemptId: ID1, prompt: 'Claude task', projectDir: project, workerId: 'claude-1' });
    assert.equal(calls[0].command, 'claude');
    assert.deepEqual(calls[0].args, ['-p', '--output-format', 'stream-json', '--verbose', '--model', DEFAULT_CLAUDE_MODEL, '--permission-mode', 'bypassPermissions']);
    assert.equal(calls[0].opts.env.DISABLE_TELEMETRY, '1');
    assert.equal(calls[0].prompt, 'Claude task');
    const done = await jobs.wait(ID1, 500);
    assert.equal(done.status, 'completed');
    assert.equal(done.provider, 'claude');
    assert.equal(done.reply, 'Claude complete');
    assert.equal(done.sessionId, session);
    assert.deepEqual(done.tokens, { input: 12, output: 5, reasoning: 0, cache: { read: 3, write: 2 }, total: 17 });
    assert.equal(done.cost, 0.0042);
    assert.equal(done.branch, 'drvo/worker-claude-1');

    jobs.start({ attemptId: ID2, prompt: 'Next turn', projectDir: project, sessionId: session, model: 'opus' });
    assert.deepEqual(calls[1].args, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'opus', '--permission-mode', 'bypassPermissions', '--resume', session]);
    await jobs.wait(ID2, 500);

    const rate = spawner(({ child }) => {
      child.stdout.emit('data', Buffer.from(line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: "You've hit your limit · resets 3pm", session_id: session })));
    });
    const limited = createClaudeJobs({ dataDir: dir, spawnProcess: rate.spawnProcess });
    limited.start({ attemptId: ID3, prompt: 'Rate limited', projectDir: project });
    const failed = await limited.wait(ID3, 300);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'claude-rate-limited');
    assert.equal(failed.reply, null);
    assert.throws(() => limited.start({ attemptId: ID4, prompt: 'Bad session', projectDir: project, sessionId: 'not-a-session' }), /invalid-claude-job/);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(project, { recursive: true, force: true }); }
});

test('safe cleanup removes only unused clean worktrees without unpublished commits', async () => {
  const dir = await tempDir(), repo = await tempDir();
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
  const gitOut = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'DRVO Test');
    await writeFile(path.join(repo, 'README.md'), 'fixture\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-q', '-m', 'init');
    const { spawnProcess } = spawner(({ child, prompt }) => {
      if (prompt === 'Active task') return; // stays running
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(line({ type: 'text', sessionID: 'ses_cleanup', part: { type: 'text', text: 'ok' } })));
        child.emit('close', 0, null);
      });
    });
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    const tree = name => path.join(jobs.worktreesRoot, name);
    jobs.start({ attemptId: ID1, prompt: 'Clean task', projectDir: repo, workerId: 'worker-clean' });
    await jobs.wait(ID1, 500);
    jobs.start({ attemptId: ID2, prompt: 'Dirty task', projectDir: repo, workerId: 'worker-dirty' });
    await jobs.wait(ID2, 500);
    await writeFile(path.join(tree('worker-dirty'), 'dirty.txt'), 'keep me\n');
    jobs.start({ attemptId: ID3, prompt: 'Commit task', projectDir: repo, workerId: 'worker-commit' });
    await jobs.wait(ID3, 500);
    await writeFile(path.join(tree('worker-commit'), 'commit.txt'), 'unpublished\n');
    git(tree('worker-commit'), 'add', 'commit.txt');
    git(tree('worker-commit'), 'commit', '-q', '-m', 'unpublished worker commit');
    jobs.start({ attemptId: ID4, prompt: 'Active task', projectDir: repo, workerId: 'worker-active' });
    assert.equal(existsSync(tree('worker-clean')), true);

    // A configured worker is kept even when clean.
    assert.deepEqual(jobs.cleanupWorktrees(['worker-clean']).removed, []);
    const result = jobs.cleanupWorktrees(['worker-active', 'worker-dirty', 'worker-commit']);
    assert.deepEqual(result.removed, ['worker-clean']);
    assert.equal(existsSync(tree('worker-clean')), false);
    assert.notEqual(spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/drvo/worker-clean'], { windowsHide: true }).status, 0);
    assert.equal(existsSync(path.join(tree('worker-dirty'), 'dirty.txt')), true);
    assert.equal(existsSync(path.join(tree('worker-commit'), 'commit.txt')), true);
    assert.equal(gitOut(tree('worker-commit'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'drvo/worker-worker-commit');
    assert.equal(existsSync(tree('worker-active')), true);
    jobs.shutdown();
  } finally { await rm(dir, { recursive: true, force: true }); await rm(repo, { recursive: true, force: true }); }
});

test('shared CLI lifecycle runs another provider with its own command, parser and error prefix', async () => {
  const dir = await tempDir(), project = await tempDir();
  try {
    const { calls, spawnProcess } = spawner(({ child }) => {
      child.stdout.emit('data', Buffer.from(
        'plain preamble\n' +
        JSON.stringify({ message: 'provider two reply', session: 'ses_other', usage: { in: 3, out: 2 } }) + '\n'));
      child.emit('close', 0, null);
    });
    const provider = {
      id: 'other', defaultCommand: 'other-cli', commandEnv: 'DRVO_OTHER_BIN', defaultModel: 'other-default',
      modelEnv: 'DRVO_OTHER_MODEL', modelPattern: /^[a-z0-9-]+$/i, sessionPattern: /^[A-Za-z0-9_-]+$/,
      maxPromptChars: 1000, rateLimitPattern: /rate limit/i,
      buildArgs: job => ['run', '--json', job.model],
      parseEvent: (event, state) => {
        if (typeof event.message === 'string') state.texts.push(event.message);
        if (typeof event.session === 'string') state.sessionId = event.session;
        if (event.usage) {
          state.tokens.input += event.usage.in;
          state.tokens.output += event.usage.out;
          state.tokens.total = state.tokens.input + state.tokens.output;
        }
        return false;
      },
    };
    const jobs = createCliJobs({ dataDir: dir, spawnProcess }, provider);
    assert.equal(jobs.provider, 'other');
    jobs.start({ attemptId: ID1, prompt: 'Hello provider', projectDir: project });
    assert.equal(calls[0].command, 'other-cli');
    assert.deepEqual(calls[0].args, ['run', '--json', 'other-default']);
    const done = await jobs.wait(ID1, 500);
    assert.equal(done.status, 'completed');
    assert.equal(done.provider, 'other');
    assert.equal(done.reply, 'provider two reply');
    assert.equal(done.sessionId, 'ses_other');
    assert.equal(done.tokens.total, 5);
    assert.equal(existsSync(jobs.worktreesRoot), true);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(project, { recursive: true, force: true }); }
});

test('timeout and backend restart become interrupted/failed outcomes without duplicate execution', async () => {
  const dir = await tempDir();
  try {
    const { spawnProcess } = spawner(() => { /* never exits */ });
    const original = createOpenCodeJobs({ dataDir: dir, spawnProcess, timeoutMs: 15 });
    original.start({ attemptId: ID1, prompt: 'Hang' });
    const timed = await original.wait(ID1, 300);
    assert.equal(timed.status, 'failed');
    assert.equal(timed.error, 'opencode-timeout');

    original.start({ attemptId: ID2, prompt: 'Backend stops mid-run' });
    assert.equal(original.get(ID2).status, 'running');
    // Simulate a backend crash: a fresh instance sees the persisted running job.
    let respawns = 0;
    const recovered = createOpenCodeJobs({ dataDir: dir, spawnProcess: () => { respawns++; throw Error('no'); } });
    const interrupted = recovered.get(ID2);
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.error, 'backend-restarted');
    const same = recovered.start({ attemptId: ID2, prompt: 'Backend stops mid-run' });
    assert.equal(same.status, 'interrupted');
    assert.equal((await recovered.wait(ID2, 100)).status, 'interrupted');
    assert.equal(respawns, 0);
    original.shutdown();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
