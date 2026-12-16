import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createOpenCodeJobs, DEFAULT_OPENCODE_MODEL } = require('../../backend/dist/opencode.js');
const { allowed } = require('../../backend/dist/auth.js');

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';
const ID4 = '44444444-4444-4444-8444-444444444444';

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

test('allowed ext routes include only the native OpenCode job endpoints', () => {
  assert.equal(allowed('ext', 'POST', '/opencode/jobs'), true);
  assert.equal(allowed('ext', 'GET', '/opencode/jobs/' + ID1), true);
  assert.equal(allowed('ext', 'POST', '/opencode/jobs/' + ID1 + '/cancel'), true);
  assert.equal(allowed('ext', 'GET', '/opencode/jobs'), false);
  assert.equal(allowed('ext', 'DELETE', '/opencode/jobs/' + ID1), false);
  assert.equal(allowed('ext', 'POST', '/opencode/jobs/' + ID1), false);
  assert.equal(allowed('ext', 'POST', '/opencode/jobs/' + ID1 + '/other'), false);
  // The unpaired UI token can never start or inspect local CLI jobs.
  assert.equal(allowed('ui', 'POST', '/opencode/jobs'), false);
  assert.equal(allowed('ui', 'GET', '/opencode/jobs/' + ID1), false);
  assert.equal(allowed('ui', 'POST', '/opencode/jobs/' + ID1 + '/cancel'), false);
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

test('parallel jobs run independently and duplicate attempts never spawn again', async () => {
  const dir = await tempDir();
  try {
    const { calls, spawnProcess } = spawner(() => { /* complete explicitly below */ });
    const jobs = createOpenCodeJobs({ dataDir: dir, spawnProcess });
    const a = jobs.start({ attemptId: ID1, prompt: 'Task A' });
    const b = jobs.start({ attemptId: ID2, prompt: 'Task B' });
    assert.equal(a.status, 'running');
    assert.equal(b.status, 'running');
    assert.equal(calls.length, 2);
    // Same idempotency key and identical prompt returns the same running job; no second spawn.
    const duplicate = jobs.start({ attemptId: ID1, prompt: 'Task A' });
    assert.equal(duplicate.id, ID1);
    assert.equal(duplicate.status, 'running');
    assert.equal(calls.length, 2);
    assert.throws(() => jobs.start({ attemptId: ID1, prompt: 'Changed prompt' }), /opencode-job-conflict/);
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
  } finally { await rm(dir, { recursive: true, force: true }); }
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
