// End-to-end orchestration of the MOCK engineering scenario (Cut Salon + Opal Poolside).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Orchestrator, MemoryStore, RoutingTransport } from '../../src/orchestrator/orchestrator.js';
import { SimulatedTransport } from '../../src/orchestrator/sim-transport.js';
import { loadScenario, demoBehaviours, DEMO_LIMITS } from '../fixtures/engineering-demo.js';

const until = (o, pred, ms = 5000) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const tick = () => { const s = o.status(); if (pred(s)) return resolve(s); if (Date.now() - t0 > ms) return reject(new Error('timeout')); setTimeout(tick, 5); };
  tick();
});

function make(store = new MemoryStore(), events = []) {
  const sim = new SimulatedTransport(demoBehaviours());
  const transport = new RoutingTransport({ 'mock-virtual': sim });
  let o = null;
  const atRework = [];
  o = new Orchestrator({ transport, store, limits: DEMO_LIMITS, onEvent: (e) => {
    events.push(e);
    if (e.type === 'supervisor.rework' && o) atRework.push({ taskId: e.taskId, verified: o.progress().projects['demo-cut-salon'].verified, bStatus: o.state.tasks['demo-cs-b'].status });
  } });
  return { o, sim, store, events, atRework };
}

test('scenario: concurrency, dependencies, supervisor rework, blocked recovery, context restore, approval, progress', async () => {
  const events = [];
  const { o, sim, atRework } = make(new MemoryStore(), events);
  await loadScenario(o);
  let s = o.status();
  const p0 = s.progress.projects['demo-cut-salon'];
  assert.deepEqual([p0.items, p0.verified, p0.tasks, p0.accepted, p0.percent], [11, 0, 4, 0, 0]);
  assert.equal(s.tasks['demo-cs-a'].waitingOn[0], 'demo-cs-shared', 'Task A waits on the shared dependency');
  o.start();

  // Task A hits the full conversation → blocked; the integration task is blocked by its dependency.
  s = await until(o, (x) => events.some((e) => e.type === 'context.restored'));
  const restored = events.find((e) => e.type === 'context.restored');
  assert.equal(restored.from, 'demo-cs-exec-a');
  assert.ok(events.some((e) => e.type === 'task.blocked' && e.taskId === 'demo-cs-a' && e.reason === 'context-limit'));
  assert.ok(events.some((e) => e.type === 'task.blocked' && e.taskId === 'demo-cs-int'), 'integration blocked by dependency');

  // Everything that can run runs; the integration task then waits for operator approval.
  s = await until(o, (x) => x.tasks['demo-cs-int'].status === 'awaiting-approval');
  assert.ok(events.some((e) => e.type === 'task.queued' && e.taskId === 'demo-cs-int' && e.recovered), 'blocked integration task recovered');
  assert.deepEqual(s.pendingApprovals, [{ taskId: 'demo-cs-int', kind: 'awaiting-approval' }]);
  assert.equal(s.progress.projects['demo-cut-salon'].verified, 9, 'shared + A + B accepted = 9/11 items');
  assert.equal(s.progress.projects['demo-cut-salon'].percent, 82);
  // Phase 02: the agent keeps its identity; only its conversation is replaced.
  const ex = s.agents['demo-cs-exec-a'];
  assert.equal(ex.session, 'active');
  assert.equal(ex.conversation.key, 'demo-cs-exec-a~2', 'new conversation');
  assert.equal(ex.conversations.length, 1, 'old conversation kept in the identity history');
  assert.equal(s.tasks['demo-cs-a'].agentId, 'demo-cs-exec-a', 'Task A stays with the same agent identity');
  assert.equal(s.tasks['ctx:demo-cs-exec-a:1'].status, 'completed', 'context handover delivered first');
  assert.match(s.tasks['ctx:demo-cs-exec-a:1'].command, /DRVO CONTEXT HANDOVER/);
  assert.match(s.tasks['ctx:demo-cs-exec-a:1'].command, /Verified completed work: ledger schema; ledger service; ledger unit tests/);
  assert.equal(s.contexts['demo-cs-exec-a'].restoredFrom, 'demo-cs-exec-a');
  // Opal ran independently and is complete
  assert.equal(s.progress.projects['demo-opal-poolside'].percent, 100);

  // Rework: B was rejected once; during that time it counted 0 verified items
  assert.ok(s.tasks['demo-cs-b#rework1'], 'rework round created');
  assert.equal(s.tasks['demo-cs-b'].approved, false);
  assert.equal(s.tasks['demo-cs-b#rework1'].approved, true);
  assert.equal(atRework.length, 1);
  assert.ok(atRework[0].verified <= 6, `rejected Task B items not counted (verified=${atRework[0].verified})`);
  assert.equal(atRework[0].bStatus, 'completed', 'B was completed but not accepted at rework time');

  // Concurrent execution across projects
  assert.ok(sim.maxConcurrent >= 2, `max concurrent dispatches ${sim.maxConcurrent}`);

  o.approve('demo-cs-int');
  s = await o.idle();
  assert.equal(s.tasks['demo-cs-int'].status, 'completed');
  assert.equal(s.tasks['demo-cs-int'].approved, true);
  assert.equal(s.progress.overall.percent, 100);
  assert.deepEqual(s.progress.overall, { items: 15, verified: 15, percent: 100 });

  // Exactly-once: no task id was sent twice
  const ids = sim.sent.map((x) => x.taskId);
  assert.equal(ids.length, new Set(ids).size);
  assert.ok(!ids.includes('demo-cs-a') || sim.attempts['demo-cs-a'] === 2, 'Task A: 1 refused (pre-send) + 1 sent');
});

test('scenario: safe stop, checkpoint restore mid-run, and resume to completion without re-sending', async () => {
  const store = new MemoryStore();
  const { o, sim } = make(store);
  await loadScenario(o);
  o.start();
  await until(o, (x) => x.tasks['demo-cs-int'].status === 'awaiting-approval');
  o.stop('operator');
  o.approve('demo-cs-int');
  await new Promise((r) => setTimeout(r, 60));
  let s = o.status();
  assert.equal(s.run, 'stopped');
  assert.equal(s.tasks['demo-cs-int'].status, 'queued', 'approved but not dispatched while stopped');
  assert.ok(!sim.sent.some((x) => x.taskId === 'demo-cs-int'));
  await o.flush();

  // "restart": new orchestrator from the checkpoint and a fresh transport
  const sim2 = new SimulatedTransport(demoBehaviours());
  for (const id of Object.keys(store.data.agents)) if (!sim2.behaviours[id]) sim2.behaviours[id] = {};
  const o2 = await Orchestrator.restore({ transport: new RoutingTransport({ 'mock-virtual': sim2 }), store, limits: DEMO_LIMITS });
  s = o2.status();
  assert.equal(s.run, 'stopped');
  assert.equal(s.progress.projects['demo-cut-salon'].verified, 9, 'progress survives restore');
  o2.start();
  s = await o2.idle();
  assert.equal(s.progress.overall.percent, 100);
  const resent = sim2.sent.map((x) => x.taskId).filter((id) => !id.startsWith('demo-cs-int'));
  assert.deepEqual(resent, [], 'only the integration task and its review were sent after restore');
});

test('project pause holds one project while the other continues', async () => {
  const { o } = make();
  await loadScenario(o);
  o.pauseProject('demo-opal-poolside');
  o.start();
  let s = await until(o, (x) => x.tasks['demo-cs-int'].status === 'awaiting-approval');
  assert.equal(s.tasks['demo-op-booking'].status, 'queued');
  assert.equal(s.progress.projects['demo-opal-poolside'].percent, 0);
  o.resumeProject('demo-opal-poolside');
  s = await until(o, (x) => x.progress.projects['demo-opal-poolside'].percent === 100);
  assert.equal(s.tasks['demo-cs-int'].status, 'awaiting-approval', 'approval gate untouched');
  o.stop();
});

test('demo projects are clearly marked and fully deletable', async () => {
  const { o } = make();
  o.addProject({ id: 'real-project', name: 'Real (non-demo)' });
  o.addAgent({ id: 'real-agent', projectId: 'real-project' });
  o.enqueue('real-agent', { id: 'real-task', command: 'x', checklist: ['k'] });
  await loadScenario(o);
  const s0 = o.status();
  assert.ok(Object.values(s0.projects).filter((p) => p.id.startsWith('demo-')).every((p) => p.name.includes('[MOCK]') && p.mock));
  o.start();
  await until(o, (x) => x.tasks['demo-cs-int'].status === 'awaiting-approval');
  o.stop();
  await o.idle();
  await o.purge('demo-');
  const s = o.status();
  assert.deepEqual(Object.keys(s.projects), ['real-project']);
  assert.deepEqual(Object.keys(s.agents), ['real-agent']);
  assert.deepEqual(Object.keys(s.tasks), ['real-task']);
});
