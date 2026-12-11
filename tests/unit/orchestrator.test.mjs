import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Orchestrator, MemoryStore, LIVE_ORCHESTRATION_ENABLED } from '../../src/orchestrator/orchestrator.js';
import { SimulatedTransport } from '../../src/orchestrator/sim-transport.js';

const sentOnce = (tr) => {
  const ids = tr.sent.map((s) => s.taskId);
  return ids.length === new Set(ids).size;
};

test('live orchestration is hard-disabled; only simulated transports accepted', () => {
  assert.equal(LIVE_ORCHESTRATION_ENABLED, false);
  assert.throws(() => new Orchestrator({ transport: { dispatch() {}, awaitResponse() {} } }), /simulated/);
  assert.throws(() => new Orchestrator({ transport: { simulated: 'yes' } }), /simulated/);
});

test('queues, independent sessions, concurrency limit, checklists', async () => {
  const tr = new SimulatedTransport({ a: { latencyMs: 15 }, b: { latencyMs: 15 }, c: { latencyMs: 15 } });
  const o = new Orchestrator({ transport: tr, limits: { maxConcurrent: 2 } });
  for (const id of ['a', 'b', 'c']) o.addAgent({ id });
  for (const id of ['a', 'b', 'c']) for (let i = 1; i <= 3; i++) o.enqueue(id, { id: `${id}-${i}`, command: `do ${id}${i}`, checklist: ['step one', 'step two'] });
  o.start();
  const s = await o.idle();
  const tasks = Object.values(s.tasks);
  assert.equal(tasks.length, 9);
  assert.ok(tasks.every((t) => t.status === 'completed' && t.checklist.every((i) => i.done)));
  assert.equal(tr.maxConcurrent, 2, 'two sessions ran concurrently, never more');
  const aOrder = tr.sent.filter((x) => x.agentId === 'a').map((x) => x.taskId);
  assert.deepEqual(aOrder, ['a-1', 'a-2', 'a-3'], 'per-agent FIFO');
  assert.ok(sentOnce(tr));
});

test('incomplete checklist fails the task (response-state simulation)', async () => {
  const tr = new SimulatedTransport({ a: { respond: () => 'DONE: first' } });
  const o = new Orchestrator({ transport: tr });
  o.addAgent({ id: 'a' });
  o.enqueue('a', { id: 't1', command: 'x', checklist: ['first', 'second'] });
  o.start();
  const s = await o.idle();
  assert.equal(s.tasks.t1.status, 'failed');
  assert.deepEqual(s.tasks.t1.checklist.map((i) => i.done), [true, false]);
  assert.equal(s.tasks.t1.response.simulated, true);
});

test('duplicate execution prevention: duplicate ids rejected, each task sent at most once', async () => {
  const tr = new SimulatedTransport();
  const o = new Orchestrator({ transport: tr });
  o.addAgent({ id: 'a' });
  assert.equal(o.enqueue('a', { id: 'same', command: 'x', checklist: ['k'] }).accepted, true);
  assert.deepEqual(o.enqueue('a', { id: 'same', command: 'x', checklist: ['k'] }), { accepted: false, reason: 'duplicate-id' });
  o.start();
  o.start(); // double start is harmless
  await o.idle();
  assert.equal(tr.sent.length, 1);
});

test('pause and resume: run-level and per-session (other sessions keep working)', async () => {
  const tr = new SimulatedTransport({ a: { latencyMs: 10 }, b: { latencyMs: 10 } });
  const o = new Orchestrator({ transport: tr });
  o.addAgent({ id: 'a' }); o.addAgent({ id: 'b' });
  for (let i = 1; i <= 3; i++) { o.enqueue('a', { id: `a${i}`, command: 'x', checklist: ['k'] }); o.enqueue('b', { id: `b${i}`, command: 'x', checklist: ['k'] }); }
  o.pause('a');
  o.start();
  let s = await o.idle();
  assert.ok(['b1', 'b2', 'b3'].every((id) => s.tasks[id].status === 'completed'));
  assert.ok(['a1', 'a2', 'a3'].every((id) => s.tasks[id].status === 'queued'), 'paused session sent nothing');
  o.pause(); // run-level pause
  o.resume('a');
  s = await o.idle();
  assert.equal(s.tasks.a1.status, 'queued', 'run paused: still nothing sent');
  o.resume();
  s = await o.idle();
  assert.ok(['a1', 'a2', 'a3'].every((id) => s.tasks[id].status === 'completed'));
  assert.ok(sentOnce(tr));
});

test('error recovery: bounded retry only for failures before sending; circuit breaker', async () => {
  const tr = new SimulatedTransport({ a: { failBeforeSend: 2 }, h: { hardFail: true } });
  const o = new Orchestrator({ transport: tr, limits: { maxAttemptsPerTask: 3, retryBackoffMs: 5, maxConsecutiveFailures: 2 } });
  o.addAgent({ id: 'a' }); o.addAgent({ id: 'h' });
  o.enqueue('a', { id: 'r1', command: 'x', checklist: ['k'] });
  for (let i = 1; i <= 3; i++) o.enqueue('h', { id: `h${i}`, command: 'x', checklist: ['k'] });
  o.start();
  const s = await o.idle();
  assert.equal(s.tasks.r1.status, 'completed');
  assert.equal(tr.attempts.r1, 3, 'two pre-send failures, third attempt sent');
  assert.equal(tr.sent.filter((x) => x.taskId === 'r1').length, 1);
  assert.equal(s.tasks.h1.status, 'failed');
  assert.equal(s.agents.h.session, 'paused');
  assert.equal(s.agents.h.pausedReason, 'circuit-breaker');
  assert.equal(s.tasks.h3.status, 'queued', 'breaker stopped further attempts');
});

test('unknown outcome: needs-review, run stops (stopOnNeedsReview), never re-dispatched, resume gated on operator decision', async () => {
  const tr = new SimulatedTransport({ a: { unknownOnce: true } });
  const o = new Orchestrator({ transport: tr, limits: { stopOnNeedsReview: true } });
  o.addAgent({ id: 'a' });
  o.enqueue('a', { id: 'u1', command: 'x', checklist: ['k'] });
  o.enqueue('a', { id: 'u2', command: 'y', checklist: ['k'] });
  o.start();
  let s = await o.idle();
  assert.equal(s.tasks.u1.status, 'needs-review');
  assert.equal(s.run, 'stopped');
  assert.equal(s.stopReason, 'needs-review');
  assert.equal(tr.attempts.u1, 1);
  assert.equal(o.resume('a'), false, 'cannot resume a session with an unresolved review');
  assert.equal(o.resolveReview('u1', 'completed'), true);
  assert.equal(o.resume('a'), true);
  o.start();
  s = await o.idle();
  assert.equal(s.tasks.u2.status, 'completed');
  assert.equal(tr.attempts.u1, 1, 'u1 never re-sent');
});

test('persistent checkpoints: crash mid-dispatch restores as needs-review without re-sending', async () => {
  const store = new MemoryStore();
  const hanging = { simulated: true, calls: 0, dispatch() { this.calls++; return new Promise(() => {}); }, awaitResponse() { return new Promise(() => {}); } };
  const o1 = new Orchestrator({ transport: hanging, store });
  o1.addAgent({ id: 'a' });
  o1.enqueue('a', { id: 'c1', command: 'x', checklist: ['k'] });
  o1.enqueue('a', { id: 'c2', command: 'y', checklist: ['k'] });
  o1.start();
  await new Promise((r) => setTimeout(r, 20));
  await o1.flush();
  assert.equal(store.data.tasks.c1.status, 'dispatching', 'checkpoint written before dispatch');
  // "crash": discard o1, restore from the checkpoint with a healthy transport
  const tr = new SimulatedTransport();
  const o2 = await Orchestrator.restore({ transport: tr, store });
  let s = o2.status();
  assert.equal(s.run, 'paused', 'never auto-resumes after restart');
  assert.equal(s.tasks.c1.status, 'needs-review');
  assert.equal(s.tasks.c2.status, 'queued');
  o2.resolveReview('c1', 'failed');
  o2.resume('a');
  o2.resume();
  s = await o2.idle();
  assert.equal(s.tasks.c2.status, 'completed');
  assert.equal(tr.attempts.c1, undefined, 'c1 was never re-dispatched');
  assert.ok(store.saves > 5);
});

test('supervisor workflow: approval and bounded rework loop', async () => {
  let reviews = 0;
  const tr = new SimulatedTransport({ sup: { review: () => (++reviews === 1 ? 'REWORK: add tests' : 'APPROVED') } });
  const o = new Orchestrator({ transport: tr, limits: { maxReworkRounds: 2 } });
  o.addAgent({ id: 'exec' });
  o.addAgent({ id: 'sup', role: 'supervisor' });
  o.enqueue('exec', { id: 'feat', command: 'build feature', checklist: ['code', 'docs'] });
  o.start();
  const s = await o.idle();
  assert.equal(s.tasks.feat.approved, false);
  assert.ok(s.tasks['feat#rework1'], 'rework task created');
  assert.match(s.tasks['feat#rework1'].command, /REWORK NOTES: add tests/);
  assert.equal(s.tasks['feat#rework1'].approved, true);
  assert.equal(Object.keys(s.tasks).length, 4); // feat, review0, rework1, review1

  const tr2 = new SimulatedTransport({ sup: { review: () => 'REWORK: never good enough' } });
  const o2 = new Orchestrator({ transport: tr2, limits: { maxReworkRounds: 2 } });
  o2.addAgent({ id: 'exec' }); o2.addAgent({ id: 'sup', role: 'supervisor' });
  o2.enqueue('exec', { id: 'loop', command: 'x', checklist: ['k'] });
  o2.start();
  const s2 = await o2.idle();
  const work = Object.values(s2.tasks).filter((t) => t.kind === 'work');
  assert.equal(work.length, 3, 'original + 2 rework rounds, then stops');
});

test('safe stopping conditions: budget, deadline, usage limit, operator stop', async () => {
  const tr = new SimulatedTransport();
  const o = new Orchestrator({ transport: tr, limits: { maxDispatches: 2 } });
  o.addAgent({ id: 'a' });
  for (let i = 1; i <= 4; i++) o.enqueue('a', { id: `b${i}`, command: 'x', checklist: ['k'] });
  o.start();
  let s = await o.idle();
  assert.equal(s.run, 'stopped'); assert.equal(s.stopReason, 'budget-exhausted'); assert.equal(tr.sent.length, 2);

  let clock = 0;
  const o2 = new Orchestrator({ transport: new SimulatedTransport(), now: () => clock, limits: { deadlineMs: 100 } });
  o2.addAgent({ id: 'a' });
  o2.start(); clock = 500;
  o2.enqueue('a', { id: 'late', command: 'x', checklist: ['k'] });
  s = await o2.idle();
  assert.equal(s.stopReason, 'deadline-reached'); assert.equal(s.tasks.late.status, 'queued');

  const tr3 = new SimulatedTransport({ a: { limitAfter: 1 } });
  const o3 = new Orchestrator({ transport: tr3 });
  o3.addAgent({ id: 'a' });
  for (let i = 1; i <= 3; i++) o3.enqueue('a', { id: `l${i}`, command: 'x', checklist: ['k'] });
  o3.start();
  s = await o3.idle();
  assert.equal(s.tasks.l2.status, 'failed'); assert.equal(s.agents.a.pausedReason, 'agent-limit'); assert.equal(s.tasks.l3.status, 'queued');

  const tr4 = new SimulatedTransport({ a: { latencyMs: 20 } });
  const o4 = new Orchestrator({ transport: tr4 });
  o4.addAgent({ id: 'a' });
  for (let i = 1; i <= 3; i++) o4.enqueue('a', { id: `s${i}`, command: 'x', checklist: ['k'] });
  o4.start();
  await new Promise((r) => setTimeout(r, 5));
  o4.stop('operator');
  s = await o4.idle();
  assert.equal(s.tasks.s1.status, 'completed', 'in-flight task finished cleanly');
  assert.equal(s.tasks.s2.status, 'queued'); assert.equal(tr4.sent.length, 1);
});

test('retry wake-up is reconstructed from a persisted queued deadline after stopping', async () => {
  const store = new MemoryStore();
  const tr = new SimulatedTransport({ a: { failBeforeSend: 1 } });
  let first;
  first = new Orchestrator({ transport: tr, store, limits: { retryBackoffMs: 100 }, onEvent: (event) => {
    if (event.type === 'task.queued' && event.retryOf) first.stop('operator');
  } });
  first.addAgent({ id: 'a' });
  first.enqueue('a', { id: 'retry', command: 'x', checklist: ['k'] });
  first.start();
  const stopped = await first.idle();
  assert.equal(stopped.run, 'stopped');
  assert.equal(stopped.tasks.retry.status, 'queued');
  assert.equal(tr.sent.length, 0);
  await first.flush();
  const next = new SimulatedTransport();
  const restored = await Orchestrator.restore({ transport: next, store });
  // Force a future persisted deadline even on a slow test runner.
  restored.state.tasks.retry.notBefore = Date.now() + 30;
  restored.start();
  const result = await restored.idle();
  assert.equal(result.tasks.retry.status, 'completed');
  assert.equal(result.tasks.retry.attempts, 2);
  assert.equal(next.sent.length, 1);
});
