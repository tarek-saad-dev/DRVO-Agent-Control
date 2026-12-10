// Phase 02: agent management, task orchestration, verified progress, communication, recovery.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Orchestrator, MemoryStore, RoutingTransport, migrate } from '../../src/orchestrator/orchestrator.js';
import { SimulatedTransport } from '../../src/orchestrator/sim-transport.js';
import { parseMockResponse, buildHandover, INSTRUCTION_MAX } from '../../src/orchestrator/work-model.js';
import { loadCoordinationScenario, coordinationBehaviours, COORDINATION_LIMITS, COORDINATION_DEMO } from '../../src/scenarios/coordination-demo.js';

const mk = (behaviours = {}, limits = {}, store = null, events = []) => {
  const sim = new SimulatedTransport(behaviours);
  const o = new Orchestrator({ transport: new RoutingTransport({ 'mock-virtual': sim }), limits, store, onEvent: (e) => events.push(e) });
  return { o, sim, events };
};
const ids = (sim) => sim.sent.map((x) => x.taskId);

function liveSetup(events = []) {
  const { o, sim } = mk({}, {}, new MemoryStore(), events);
  o.addProject({ id: 'p', name: 'Live project', mock: false });
  o.addAgent({ id: 'ex', name: 'Executor (ChatGPT)', role: 'executor', projectId: 'p', adapterId: 'chrome-chatgpt', conversation: { url: 'https://chatgpt.com/c/aaaaaaaa-1111' } });
  o.addAgent({ id: 'sv', name: 'Supervisor (ChatGPT)', role: 'supervisor', projectId: 'p', adapterId: 'chrome-chatgpt', conversation: { url: 'https://chatgpt.com/g/g-p-abc/c/bbbbbbbb-2222' } });
  return { o, sim };
}

test('project isolation: assignments, dependencies and messages cannot cross projects', () => {
  const { o } = mk();
  o.addProject({ id: 'p1' }); o.addProject({ id: 'p2' });
  o.addAgent({ id: 'a1', projectId: 'p1' }); o.addAgent({ id: 's1', role: 'supervisor', projectId: 'p1' });
  o.addAgent({ id: 'a2', projectId: 'p2' });
  assert.throws(() => o.createTask({ id: 't', projectId: 'p1', title: 'x', executorId: 'a2', criteria: ['k'] }), /cross-project-assignment/);
  assert.throws(() => o.createTask({ id: 't', projectId: 'p2', title: 'x', executorId: 'a2', supervisorId: 's1', criteria: ['k'] }), /cross-project-assignment/);
  o.createTask({ id: 't1', projectId: 'p1', title: 'x', executorId: 'a1', criteria: ['k'] });
  o.createTask({ id: 't2', projectId: 'p2', title: 'y', executorId: 'a2', criteria: ['k'] });
  assert.throws(() => o.createTask({ id: 't3', projectId: 'p2', title: 'z', executorId: 'a2', criteria: ['k'], dependsOn: ['t1'] }), /cross-project-dependency/);
  assert.throws(() => o.post({ projectId: 'p1', kind: 'request', from: 'a1', to: 'a2', body: '?' }), /cross-project-communication/);
  assert.throws(() => o.enqueue('a2', { id: 'u', command: 'x', checklist: ['k'], projectId: 'p1' }), /cross-project-assignment/);
  const s = o.status();
  assert.deepEqual(Object.keys(s.progress.projects).sort(), ['p1', 'p2']);
  assert.equal(s.progress.projects.p1.items, 1);
});

test('executor and supervisor roles: validation, reassignment rules', () => {
  const { o } = mk();
  o.addProject({ id: 'p' });
  assert.throws(() => o.addAgent({ id: 'x', role: 'boss' }), /role must be/);
  o.addAgent({ id: 'e', projectId: 'p' }); o.addAgent({ id: 's', role: 'supervisor', projectId: 'p' });
  assert.throws(() => o.createTask({ id: 't', projectId: 'p', title: 'x', executorId: 'e', supervisorId: 'e', criteria: ['k'] }), /supervisor-must-differ/);
  o.createTask({ id: 't', projectId: 'p', title: 'x', executorId: 'e', supervisorId: 's', criteria: ['k'] });
  assert.throws(() => o.updateAgent('e', { role: 'supervisor' }), /agent-has-assigned-work/, 'role change refused while work is assigned');
  o.addAgent({ id: 'e2', projectId: 'p' });
  o.updateTask('t', { executorId: 'e2' });
  assert.equal(o.state.tasks.t.agentId, 'e2');
  o.updateAgent('e', { role: 'supervisor' });
  assert.equal(o.state.agents.e.role, 'supervisor');
});

test('task creation and editing: criteria, requirements, dependency cycles, new criteria reopen work', async () => {
  const { o, sim } = mk();
  o.addProject({ id: 'p' }); o.addAgent({ id: 'e', projectId: 'p' }); o.addAgent({ id: 's', role: 'supervisor', projectId: 'p' });
  assert.throws(() => o.createTask({ id: 't', projectId: 'p', title: 'x', executorId: 'e' }), /acceptance-criteria-required/);
  o.createTask({ id: 'a', projectId: 'p', title: 'A', requirements: 'req A', executorId: 'e', supervisorId: 's', criteria: ['a1', 'a2'] });
  o.createTask({ id: 'b', projectId: 'p', title: 'B', executorId: 'e', supervisorId: 's', criteria: ['b1'], dependsOn: ['a'] });
  assert.throws(() => o.updateTask('a', { dependsOn: ['b'] }), /dependency-cycle/);
  o.updateTask('a', { title: 'A (renamed)', requirements: 'req A v2' });
  assert.equal(o.state.tasks.a.title, 'A (renamed)');
  assert.equal(o.state.tasks.a.requirements, 'req A v2');
  o.start();
  let s = await o.idle();
  assert.equal(s.rootStatus.a, 'accepted');
  assert.equal(s.progress.tasks.a.percent, 100);
  o.updateTask('a', { addCriteria: ['a3 docs'] });
  s = await o.idle();
  assert.ok(s.tasks['a#rework1'] || Object.keys(s.tasks).some((k) => k.startsWith('a#rework')), 'continuation round for the new criterion');
  assert.equal(s.progress.tasks.a.items, 3);
  assert.equal(s.progress.tasks.a.verified, 3);
  assert.ok(ids(sim).filter((x) => x === 'a').length === 1, 'original never resent');
});

test('verified progress: executor claims never count; operator verification needs evidence', async () => {
  const { o } = mk();
  o.addProject({ id: 'p' }); o.addAgent({ id: 'e', projectId: 'p' });
  o.createTask({ id: 't', projectId: 'p', title: 'unsupervised', executorId: 'e', criteria: ['c1', 'c2'] });
  o.start();
  let s = await o.idle();
  assert.equal(s.tasks.t.status, 'completed', 'executor reported all done');
  assert.deepEqual([s.progress.projects.p.verified, s.progress.projects.p.claimed, s.progress.projects.p.percent], [0, 2, 0], 'claims are not progress');
  assert.match(s.nextActions.t.text, /Verify 2 claimed criteria/);
  assert.throws(() => o.verifyCriteria('t', ['t:c1'], {}), /evidence-required/);
  o.verifyCriteria('t', ['t:c1'], { note: 'Checked PR #12, tests green', ref: 'PR #12' });
  s = o.status();
  assert.equal(s.progress.projects.p.verified, 1);
  assert.equal(s.progress.projects.p.percent, 50);
  const ev = s.tasks.t.criteria[0].evidence.at(-1);
  assert.deepEqual([ev.kind, ev.source, ev.note, ev.ref], ['operator', 'operator-recorded', 'Checked PR #12, tests green', 'PR #12']);
  assert.equal(s.rootStatus.t, 'in-progress');
});

test('rework: only the affected criteria return to rework; evidence is preserved and superseded', async () => {
  let n = 0;
  const { o, events } = mk({ s: { review: () => (++n === 1 ? 'REWORK: second item incomplete\nREWORK-CRITERIA: c2' : 'APPROVED') } });
  const progressAtRework = [];
  o.onEvent = (e) => { events.push(e); if (e.type === 'supervisor.rework') progressAtRework.push(o.progress().tasks.t); };
  o.addProject({ id: 'p' }); o.addAgent({ id: 'e', projectId: 'p' }); o.addAgent({ id: 's', role: 'supervisor', projectId: 'p' });
  o.createTask({ id: 't', projectId: 'p', title: 'T', executorId: 'e', supervisorId: 's', criteria: ['c1', 'c2', 'c3'] });
  o.start();
  const s = await o.idle();
  assert.deepEqual([progressAtRework[0].verified, progressAtRework[0].rework], [2, 1], 'c1,c3 verified; c2 back to rework');
  assert.deepEqual(s.tasks['t#rework1'].checklist.map((i) => i.text), ['c2'], 'rework round covers only c2');
  assert.equal(s.progress.tasks.t.verified, 3);
  const c2 = s.tasks.t.criteria[1];
  assert.deepEqual(c2.evidence.map((e) => e.kind), ['executor-claim', 'review-requested', 'supervisor-rework', 'executor-claim', 'review-requested', 'supervisor-review']);
  assert.equal(c2.evidence.find((e) => e.kind === 'supervisor-rework').note, 'second item incomplete');
});

test('mock orchestration: planning, independent vs dependent subtasks, contract, request, conflict, rework, recovery, approval', async () => {
  const events = [];
  const { o, sim } = mk(coordinationBehaviours(), COORDINATION_LIMITS, new MemoryStore(), events);
  const activeWriters = new Set();
  let overlap = false;
  o.onEvent = (e) => {
    events.push(e);
    const t = o.state.tasks[e.taskId];
    if (!t || t.kind !== 'work' || !o.state.tasks[t.rootId]?.writes?.includes('db:customers')) return;
    if (e.type === 'task.dispatching') { activeWriters.add(t.rootId); if (activeWriters.size > 1) overlap = true; }
    if (['task.completed', 'task.failed', 'task.needs-review', 'task.blocked'].includes(e.type)) activeWriters.delete(t.rootId);
  };
  await loadCoordinationScenario(o);
  let s = o.status();
  assert.deepEqual(s.tasks['demo-cs-referral/events'].waitingOn, ['contract:rewards-ledger-api'], 'dependent subtask waits for the contract');
  assert.deepEqual(s.tasks['demo-cs-referral/gen'].waitingOn, [], 'independent subtask is free to run');
  assert.ok(Object.values(s.conflicts).some((c) => c.resource === 'db:customers' && c.tasks.includes('demo-cs-cutclub/billing')), 'potential conflict detected');
  o.start();
  s = await o.idle();
  const sent = ids(sim);
  assert.ok(sent.indexOf('demo-cs-referral/gen') < sent.indexOf('demo-cs-referral/events'), 'independent subtask ran before the dependent one');
  assert.ok(sent.indexOf('demo-cs-cutclub/tiers') < sent.indexOf('demo-cs-ledger#review0'), 'Task B kept working while the ledger was in review');
  assert.ok(sent.indexOf('demo-op-booking#plan') >= 0 && s.tasks['demo-op-booking'].children.length === 3, 'Opal planned into 3 subtasks');
  assert.equal(overlap, false, 'two db:customers writers were never in flight together');
  assert.equal(s.projects['demo-cut-salon'].contracts['rewards-ledger-api'].state, 'agreed');
  assert.equal(s.projects['demo-cut-salon'].decisions.length >= 1, true);
  const req = s.comms.find((m) => m.kind === 'request');
  assert.deepEqual([req.from, req.to, req.state], ['demo-cs-exec-b', 'demo-cs-exec-a', 'answered']);
  assert.ok(s.comms.some((m) => m.kind === 'answer' && m.replyTo === req.id && /referral\.converted/.test(m.body)));
  assert.ok(events.some((e) => e.type === 'supervisor.rework' && e.rootId === 'demo-cs-cutclub/tiers'));
  assert.ok(events.some((e) => e.type === 'context.restored' && e.agentId === 'demo-cs-exec-a'));
  assert.equal(s.agents['demo-cs-exec-a'].conversation.key, 'demo-cs-exec-a~2');
  assert.equal(s.tasks['demo-cs-int'].status, 'awaiting-approval');
  assert.equal(s.delivery['demo-cut-salon'].ready, false);
  assert.equal(s.progress.projects['demo-opal-poolside'].percent, 100);
  o.approve('demo-cs-int');
  s = await o.idle();
  assert.deepEqual(s.progress.overall, { items: 21, verified: 21, percent: 100 });
  assert.equal(s.delivery['demo-cut-salon'].ready, true);
  assert.equal(sent.length, new Set(sent).size, 'nothing sent twice');
  assert.equal(ids(sim).length, new Set(ids(sim)).size);
  assert.ok(sim.maxConcurrent >= 2, 'projects ran concurrently');
});

test('a blocked agent does not interrupt independent agents (unknown outcome pauses only that agent)', async () => {
  const { o, sim } = mk({ a: { unknownOnce: true }, b: { latencyMs: 10 } });
  o.addProject({ id: 'p' }); o.addAgent({ id: 'a', projectId: 'p' }); o.addAgent({ id: 'b', projectId: 'p' });
  o.createTask({ id: 'ta', projectId: 'p', title: 'A', executorId: 'a', criteria: ['k'] });
  o.createTask({ id: 'ta2', projectId: 'p', title: 'A2', executorId: 'a', criteria: ['k'] });
  for (let i = 1; i <= 3; i++) o.createTask({ id: `tb${i}`, projectId: 'p', title: `B${i}`, executorId: 'b', criteria: ['k'] });
  o.start();
  const s = await o.idle();
  assert.equal(s.run, 'running');
  assert.equal(s.tasks.ta.status, 'needs-review');
  assert.equal(s.agents.a.session, 'paused');
  assert.equal(s.tasks.ta2.status, 'queued', 'the affected agent sends nothing more');
  assert.ok(['tb1', 'tb2', 'tb3'].every((id) => s.tasks[id].status === 'completed'), 'independent agent finished its queue');
  assert.equal(sim.attempts.ta, 1);
});

test('Chrome ChatGPT adapter: never dispatched; instructions prepared; operator-mediated workflow to verified progress', async () => {
  const events = [];
  const { o, sim } = liveSetup(events);
  o.createTask({ id: 'feat', projectId: 'p', title: 'Login form', requirements: 'Email + password, validation', executorId: 'ex', supervisorId: 'sv', criteria: ['form renders', 'validation errors shown'] });
  o.start();
  let s = o.status();
  assert.equal(sim.sent.length, 0, 'the engine never dispatches to a live agent');
  assert.equal(s.tasks.feat.status, 'awaiting-operator');
  assert.match(s.tasks.feat.prepared, /Login form/);
  assert.match(s.tasks.feat.prepared, /- form renders\n- validation errors shown/);
  assert.match(s.tasks.feat.prepared, /Email \+ password/);
  assert.equal(s.agentStates.ex, 'awaiting operator send');
  assert.match(s.nextActions.feat.text, /Send the prepared work instruction to Executor \(ChatGPT\)/);

  // association + duplicate guards
  assert.throws(() => o.operatorSent('feat', { agentId: 'sv', outcome: 'verified' }), /wrong-task-association/);
  assert.throws(() => o.operatorResult('feat', { claimed: ['feat:c1'] }), /not-awaiting-result/);
  assert.equal(o.operatorSent('feat', { agentId: 'ex', outcome: 'failed', code: 'live-not-confirmed' }), 'awaiting-operator', 'nothing sent → still awaiting');
  assert.equal(o.operatorSent('feat', { agentId: 'ex', outcome: 'verified', commandHash: 'abc' }), 'awaiting-response');
  assert.throws(() => o.operatorSent('feat', { agentId: 'ex', outcome: 'verified' }), /not-awaiting-send/, 'a second send of the same unit is refused');
  assert.equal(o.status().tasks.feat.commands.length, 2);

  // operator records the executor's result → criteria claimed (0 progress) → review prepared for the supervisor
  o.operatorResult('feat', { claimed: ['feat:c1', 'feat:c2'], summary: 'Implemented', refs: { commits: ['abc123'] }, tests: [{ name: 'login.spec', result: 'PASS' }] });
  s = o.status();
  assert.equal(s.progress.projects.p.verified, 0);
  assert.equal(s.progress.projects.p.underReview, 2);
  const rev = s.awaitingOperator.find((x) => x.kind === 'review');
  assert.equal(rev.agentId, 'sv');
  assert.match(s.tasks[rev.taskId].prepared, /Criteria claimed complete by the executor/);
  assert.match(s.tasks[rev.taskId].prepared, /commits: abc123/);
  o.operatorSent(rev.taskId, { agentId: 'sv', outcome: 'verified' });
  assert.throws(() => o.operatorResult(rev.taskId, { verdict: 'approved' }), /evidence-required/);
  o.operatorResult(rev.taskId, { verdict: 'rework', notes: 'validation message wording', reworkCriteria: ['feat:c2'], evidence: 'supervisor reply 10:41' });
  s = o.status();
  assert.deepEqual(s.tasks.feat.criteria.map((c) => c.state), ['verified', 'rework']);
  assert.equal(s.progress.projects.p.percent, 50);
  const rw = s.awaitingOperator.find((x) => x.taskId === 'feat#rework1');
  assert.ok(rw, 'rework round prepared for the executor');
  assert.match(s.tasks['feat#rework1'].prepared, /Supervisor rework notes: validation message wording/);
  o.operatorSent('feat#rework1', { agentId: 'ex', outcome: 'verified' });
  o.operatorResult('feat#rework1', { claimed: ['feat:c2'] });
  const rev2 = o.status().awaitingOperator.find((x) => x.kind === 'review');
  o.operatorSent(rev2.taskId, { agentId: 'sv', outcome: 'verified' });
  o.operatorResult(rev2.taskId, { verdict: 'approved', evidence: 'supervisor reply 10:55: APPROVED' });
  s = o.status();
  assert.equal(s.progress.projects.p.percent, 100);
  assert.equal(s.rootStatus.feat, 'accepted');
  assert.equal(sim.sent.length, 0, 'still nothing dispatched by the engine');
  assert.ok(events.filter((e) => e.audit).length >= 6, 'operator actions are audit events');
});

test('Chrome ChatGPT adapter: unknown send outcome → needs-review, never re-prepared; global pause holds preparation', () => {
  const { o } = liveSetup();
  o.createTask({ id: 'a', projectId: 'p', title: 'A', executorId: 'ex', criteria: ['k'] });
  o.createTask({ id: 'b', projectId: 'p', title: 'B', executorId: 'ex', criteria: ['k'] });
  assert.equal(o.state.tasks.a.status, 'awaiting-operator');
  assert.equal(o.state.tasks.b.status, 'queued', 'one outstanding unit per live agent');
  o.operatorSent('a', { agentId: 'ex', outcome: 'unknown' });
  assert.equal(o.state.tasks.a.status, 'needs-review');
  assert.equal(o.state.agents.ex.session, 'paused');
  assert.equal(o.state.tasks.b.status, 'queued', 'nothing else prepared for the paused agent');
  o.resolveReview('a', 'completed');
  assert.equal(o.state.tasks.a.status, 'awaiting-response', 'confirmed as sent → the operator records the result next');
  o.operatorResult('a', { claimed: ['a:c1'] });
  o.resume('ex');
  assert.equal(o.state.tasks.b.status, 'awaiting-operator');
  o.cancel('b');
  o.createTask({ id: 'c', projectId: 'p', title: 'C', executorId: 'ex', criteria: ['k'] });
  o.pause();
  assert.equal(o.state.tasks.c.status, 'awaiting-operator', 'already prepared stays');
  o.cancel('c');
  o.createTask({ id: 'd', projectId: 'p', title: 'D', executorId: 'ex', criteria: ['k'] });
  assert.equal(o.state.tasks.d.status, 'queued', 'paused run prepares nothing new');
  o.resume();
  assert.equal(o.state.tasks.d.status, 'awaiting-operator');
  o.setAvailability('ex', false, 'tab-closed');
  assert.equal(o.agentStates().ex, 'unavailable (tab-closed)');
});

test('agent communication: decisions, contracts (agree, change → re-review), requests to live agents are prepared', () => {
  const { o } = liveSetup();
  const d = o.post({ projectId: 'p', kind: 'decision', from: 'operator', body: 'Use Postgres 16' });
  assert.equal(o.state.projects.p.decisions[0].text, 'Use Postgres 16');
  o.post({ projectId: 'p', kind: 'contract', from: 'ex', contract: { name: 'points-api', version: 1, body: 'credit(id, n)' } });
  assert.equal(o.state.projects.p.contracts['points-api'].state, 'proposed');
  o.createTask({ id: 'uses', projectId: 'p', title: 'Uses API', executorId: 'ex', criteria: ['k'], needsContracts: ['points-api'] });
  assert.deepEqual(o.state.tasks.uses.waitingOn, ['contract:points-api']);
  assert.equal(o.state.tasks.uses.status, 'queued', 'not prepared while the contract is not agreed');
  o.agreeContract('p', 'points-api');
  assert.equal(o.state.tasks.uses.status, 'awaiting-operator');
  o.operatorSent('uses', { agentId: 'ex', outcome: 'verified' });
  o.operatorResult('uses', { claimed: ['uses:c1'] });
  o.verifyCriteria('uses', ['uses:c1'], { note: 'checked' });
  assert.equal(o.progress().tasks.uses.verified, 1);
  o.post({ projectId: 'p', kind: 'contract', from: 'ex', contract: { name: 'points-api', version: 2, body: 'credit(id, n, source)' } });
  assert.equal(o.state.tasks.uses.criteria[0].state, 'under-review', 'contract change invalidates verification');
  assert.equal(o.progress().tasks.uses.verified, 0);
  assert.ok(Object.values(o.state.conflicts).some((c) => c.type === 'contract-changed' && c.tasks.includes('uses')));
  const q = o.post({ projectId: 'p', kind: 'request', from: 'ex', to: 'sv', body: 'Which DB schema version?' });
  const unit = o.state.tasks[`${q.id}#ask`];
  assert.equal(unit.status, 'awaiting-operator');
  assert.match(unit.prepared, /Information request from Executor \(ChatGPT\)/);
  o.operatorSent(unit.id, { agentId: 'sv', outcome: 'verified' });
  o.operatorResult(unit.id, { answer: 'v7' });
  assert.equal(o.state.comms.find((m) => m.id === q.id).state, 'answered');
  assert.ok(o.state.comms.some((m) => m.kind === 'answer' && m.replyTo === q.id && m.body === 'v7'));
  assert.ok(d.id);
});

test('conflict resolution: serialize adds an ordering dependency and records a decision', () => {
  const { o } = mk();
  o.addProject({ id: 'p' }); o.addAgent({ id: 'a', projectId: 'p' }); o.addAgent({ id: 'b', projectId: 'p' });
  o.createTask({ id: 'x', projectId: 'p', title: 'X', executorId: 'a', criteria: ['k'], writes: ['db:orders'] });
  o.createTask({ id: 'y', projectId: 'p', title: 'Y', executorId: 'b', criteria: ['k'], writes: ['db:orders'] });
  const c = Object.values(o.status().conflicts)[0];
  assert.equal(c.state, 'open');
  assert.equal(o.resolveConflict(c.id, { resolution: 'serialize', note: 'X first' }), true);
  assert.deepEqual(o.state.tasks.y.dependsOn, ['x']);
  assert.ok(o.state.projects.p.decisions.some((d) => /serialize/.test(d.text)));
});

test('context handover: complete sections, identity kept across replacement, ≤ command limit', () => {
  const { o } = liveSetup();
  o.post({ projectId: 'p', kind: 'decision', body: 'REST, not GraphQL' });
  o.createTask({ id: 't', projectId: 'p', title: 'Checkout', requirements: 'Card + wallet', executorId: 'ex', supervisorId: 'sv', criteria: ['card flow', 'wallet flow'] });
  o.operatorSent('t', { agentId: 'ex', outcome: 'verified' });
  o.operatorResult('t', { claimed: ['t:c1'], refs: { repos: ['cutsalon/web'], branches: ['feat/checkout'], commits: ['9e1f'], prs: ['#42'], files: ['src/pay.ts'] }, tests: [{ name: 'pay.spec', result: 'PASS' }] });
  o.addBlocker('t', 'Waiting for sandbox keys');
  const cp = o.checkpoint('ex');
  const t = cp.tasks[0];
  for (const k of ['requirements', 'checklist', 'verifiedWork', 'remainingWork', 'criteria', 'decisions', 'refs', 'tests', 'blockers', 'pendingApprovals', 'nextAction']) assert.ok(k in t, k);
  assert.deepEqual(t.blockers, ['Waiting for sandbox keys']);
  const text = buildHandover(cp);
  for (const re of [/Original requirements: Card \+ wallet/, /Acceptance criteria: card flow \(claimed\); wallet flow \(open\)/, /Remaining work:/, /Technical decisions: REST, not GraphQL/, /repos: cutsalon\/web/, /branches: feat\/checkout/, /commits: 9e1f/, /prs: #42/, /Test results: pay\.spec=PASS/, /Known blockers: Waiting for sandbox keys/, /Next required action:/]) assert.match(text, re);
  assert.ok(text.length <= INSTRUCTION_MAX);
  const before = o.state.agents.ex.conversation.url;
  const r = o.replaceConversation('ex', { url: 'https://chatgpt.com/c/cccccccc-3333', reason: 'conversation too long' });
  const a = o.state.agents.ex;
  assert.equal(r.agentId, 'ex');
  assert.equal(a.conversation.url, 'https://chatgpt.com/c/cccccccc-3333');
  assert.equal(a.conversations[0].url, before);
  assert.equal(o.state.tasks.t.agentId, 'ex', 'task stays with the same identity');
  const ctx = o.state.tasks['ctx:ex:1'];
  assert.equal(ctx.status, 'awaiting-operator', 'handover prepared first for the new conversation');
  assert.match(ctx.prepared, /DRVO CONTEXT HANDOVER/);
  assert.equal(o.state.contexts.ex.checkpoints.at(-1).reason, 'replacement');
  const big = buildHandover({ ...cp, tasks: Array(40).fill(t) });
  assert.ok(big.length <= INSTRUCTION_MAX && /Truncated/.test(big));
});

test('checkpoint restoration and agent identity persistence across restarts', async () => {
  const store = new MemoryStore();
  const { o } = mk({}, {}, store);
  o.addProject({ id: 'p' });
  o.addAgent({ id: 'live', projectId: 'p', adapterId: 'chrome-chatgpt' });
  o.addAgent({ id: 'm', projectId: 'p' });
  o.createTask({ id: 't', projectId: 'p', title: 'T', executorId: 'live', criteria: ['k'] });
  o.operatorSent('t', { agentId: 'live', outcome: 'verified' });
  o.replaceConversation('m', { key: 'm~9' });
  await o.flush();
  const o2 = await Orchestrator.restore({ transport: new RoutingTransport({ 'mock-virtual': new SimulatedTransport() }), store });
  const s = o2.status();
  assert.equal(s.tasks.t.status, 'awaiting-response', 'a live unit awaiting the operator result is NOT turned into needs-review');
  assert.equal(s.agents.m.conversation.key, 'm~9');
  assert.equal(s.agents.m.conversations.length, 1);
  assert.equal(s.agents.live.id, 'live');
  o2.operatorResult('t', { claimed: ['t:c1'] });
  assert.equal(o2.status().tasks.t.criteria[0].state, 'claimed');
});

test('safe cancellation: unsent units cancelled, in-flight units finish and are recorded', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { o, sim } = mk({ e: { gate } });
  o.addProject({ id: 'p' }); o.addAgent({ id: 'e', projectId: 'p' });
  o.createTask({ id: 'g', projectId: 'p', title: 'G', executorId: 'e', subtasks: [{ key: 'one', title: 'one', criteria: ['k'] }, { key: 'two', title: 'two', criteria: ['k'], after: ['one'] }] });
  o.start();
  await new Promise((r) => setTimeout(r, 20));
  const r = o.cancelTask('g');
  assert.deepEqual(r.inflight, ['g/one']);
  assert.deepEqual(r.cancelled, ['g/two']);
  release();
  const s = await o.idle();
  assert.equal(s.tasks['g/one'].status, 'completed', 'in-flight unit finished and was recorded');
  assert.equal(s.rootStatus.g, 'cancelled');
  assert.deepEqual(ids(sim), ['g/one']);
  assert.equal(s.progress.tasks.g, undefined, 'cancelled tasks are excluded from progress');
});

test('blockers gate a task until resolved; next action names the blocker', async () => {
  const { o, sim } = mk();
  o.addProject({ id: 'p' }); o.addAgent({ id: 'e', projectId: 'p' });
  o.createTask({ id: 't', projectId: 'p', title: 'T', executorId: 'e', criteria: ['k'] });
  const b = o.addBlocker('t', 'Missing API key');
  o.start();
  let s = await o.idle();
  assert.equal(s.tasks.t.status, 'blocked');
  assert.match(s.nextActions.t.text, /Resolve blocker: Missing API key/);
  assert.equal(sim.sent.length, 0);
  o.resolveBlocker('t', b.id, 'key provided');
  s = await o.idle();
  assert.equal(s.tasks.t.status, 'completed');
});

test('planning (mock): the planner produces subtasks with dependencies and resources', async () => {
  const { o } = mk({ s: { plan: () => 'SUBTASK a: First | x1; x2 | writes: db:a\nSUBTASK b: Second | y1 | after: a' } });
  o.addProject({ id: 'p' }); o.addAgent({ id: 'e', projectId: 'p' }); o.addAgent({ id: 's', role: 'supervisor', projectId: 'p' });
  o.createTask({ id: 'big', projectId: 'p', title: 'Big', executorId: 'e', supervisorId: 's', plan: true });
  assert.equal(o.status().rootStatus.big, 'planning');
  o.start();
  const s = await o.idle();
  assert.deepEqual(s.tasks.big.children, ['big/a', 'big/b']);
  assert.deepEqual(s.tasks['big/b'].dependsOn, ['big/a']);
  assert.deepEqual(s.tasks['big/a'].writes, ['db:a']);
  assert.equal(s.rootStatus.big, 'accepted');
  assert.equal(s.progress.tasks.big.items, 3);
});

test('schema migration v1 → v2 keeps v0.1.0 data and accepted work', () => {
  const v1 = {
    run: 'stopped', projects: { p: { id: 'p', name: 'P', mock: true, paused: false } },
    agents: { e: { id: 'e', name: 'E', role: 'executor', projectId: 'p', adapterId: 'mock-virtual', session: 'active' }, s: { id: 's', name: 'S', role: 'supervisor', projectId: 'p', adapterId: 'mock-virtual', session: 'active' } },
    tasks: {
      t: { id: 't', rootId: 't', kind: 'work', round: 0, agentId: 'e', projectId: 'p', supervisorId: 's', checklist: [{ id: 't:1', text: 'k', done: true }], status: 'completed', approved: true, dependsOn: [], history: [] },
      u: { id: 'u', rootId: 'u', kind: 'work', round: 0, agentId: 'e', projectId: 'p', supervisorId: null, checklist: [{ id: 'u:1', text: 'k', done: false }], status: 'queued', dependsOn: [], history: [] },
    },
    order: ['t', 'u'], contexts: {},
  };
  const m = migrate(v1);
  assert.equal(m.schema, 2);
  assert.equal(m.tasks.t.criteria[0].state, 'verified');
  assert.equal(m.tasks.t.criteria[0].evidence[0].source, 'migrated-v1');
  assert.equal(m.tasks.u.criteria[0].state, 'open');
  assert.equal(m.agents.e.conversation.key, 'e');
  assert.equal(v1.schema, undefined, 'input not mutated');
});

test('mock response parsing (local mock only)', () => {
  const r = parseMockResponse('DONE: a\nREF commit: 1a2b\nTEST unit: PASS fast\nDECISION: d\nCONTRACT api v2: x()\nREQUEST @peer: q?\nSUBTASK k: T | c1; c2 | after: j | writes: db:x | needs: api\nANSWER: yes\nREWORK: n\nREWORK-CRITERIA: c1');
  assert.deepEqual(r.claimed, ['a']);
  assert.deepEqual(r.refs.commits, ['1a2b']);
  assert.deepEqual(r.tests, [{ name: 'unit', result: 'PASS', note: 'fast' }]);
  assert.deepEqual(r.contracts, [{ name: 'api', version: 2, body: 'x()' }]);
  assert.deepEqual(r.requests, [{ to: 'peer', body: 'q?' }]);
  assert.deepEqual(r.subtasks[0], { key: 'k', title: 'T', criteria: ['c1', 'c2'], after: ['j'], writes: ['db:x'], needsContracts: ['api'] });
  assert.deepEqual([r.answer, r.verdict, r.notes, r.reworkCriteria], ['yes', 'rework', 'n', ['c1']]);
});

test('coordination demo is clearly marked mock data', () => {
  const text = JSON.stringify(COORDINATION_DEMO);
  assert.ok(!/https?:\/\//.test(text));
  assert.ok(COORDINATION_DEMO.projects.every((p) => p.id.startsWith('demo-') && p.name.includes('[MOCK]')));
  assert.ok(COORDINATION_DEMO.agents.every((a) => a.id.startsWith('demo-')));
});

// ---------------- regression tests for the independent review findings ----------------
test('review #1/#2: a step claimed for sending cannot be re-gated, reassigned, cancelled or re-prepared; restart → needs-review', async () => {
  const store = new MemoryStore();
  const { o } = mk({}, {}, store);
  o.addProject({ id: 'p' });
  o.addAgent({ id: 'ex', projectId: 'p', adapterId: 'chrome-chatgpt' });
  o.addAgent({ id: 'ex2', projectId: 'p', adapterId: 'chrome-chatgpt' });
  o.createTask({ id: 'dep', projectId: 'p', title: 'dep', executorId: 'ex2', criteria: ['k'] });
  o.createTask({ id: 't', projectId: 'p', title: 'T', executorId: 'ex', criteria: ['k'] });
  assert.throws(() => o.beginOperatorSend('t', 'ex2'), /wrong-task-association/);
  await o.beginOperatorSend('t', 'ex');
  assert.equal(o.state.tasks.t.status, 'sending');
  assert.throws(() => o.beginOperatorSend('t', 'ex'), /not-awaiting-send/, 'second claim refused');
  // changes during the armed window must not touch the step
  o.addBlocker('t', 'late blocker');
  assert.equal(o.state.tasks.t.status, 'sending');
  assert.throws(() => o.updateTask('t', { executorId: 'ex2' }), /task-in-flight/);
  assert.equal(o.cancel('t'), false);
  assert.deepEqual(o.cancelTask('t').inflight, ['t']);
  assert.throws(() => o.retireAgent('ex'), /agent-busy/);
  // restart while sending: unknown outcome, never resendable
  await o.flush();
  const o2 = await Orchestrator.restore({ transport: new RoutingTransport({ 'mock-virtual': new SimulatedTransport() }), store });
  assert.equal(o2.state.tasks.t.status, 'needs-review');
  assert.equal(o2.state.agents.ex.session, 'paused');
  assert.throws(() => o2.beginOperatorSend('t', 'ex'), /not-awaiting-send/);
  // outcome recorded for a claimed step even after cancel was requested
  o.operatorSent('t', { agentId: 'ex', outcome: 'unknown' });
  assert.equal(o.state.tasks.t.status, 'needs-review', 'unknown outcome kept, not lost');
});

test('review #1: a refused send (nothing sent) returns the step to awaiting-operator', async () => {
  const { o } = liveSetup();
  o.createTask({ id: 't', projectId: 'p', title: 'T', executorId: 'ex', criteria: ['k'] });
  await o.beginOperatorSend('t', 'ex');
  o.operatorSent('t', { agentId: 'ex', outcome: 'rejected', code: 'live-not-confirmed' });
  assert.equal(o.state.tasks.t.status, 'awaiting-operator');
  assert.ok(o.state.tasks.t.prepared, 'prepared text kept');
});

test('review #3: a rework verdict naming unknown criteria reworks all reviewed criteria, never verifies them', () => {
  const { o } = liveSetup();
  o.createTask({ id: 't', projectId: 'p', title: 'T', executorId: 'ex', supervisorId: 'sv', criteria: ['a', 'b'] });
  o.operatorSent('t', { agentId: 'ex', outcome: 'verified' });
  o.operatorResult('t', { claimed: ['t:c1', 't:c2'] });
  const rev = Object.values(o.state.tasks).find((x) => x.kind === 'review');
  o.operatorSent(rev.id, { agentId: 'sv', outcome: 'verified' });
  o.operatorResult(rev.id, { verdict: 'rework', reworkCriteria: ['t:c99'], notes: 'n', evidence: 'e' });
  assert.deepEqual(o.state.tasks.t.criteria.map((c) => c.state), ['rework', 'rework']);
  assert.equal(o.progress().tasks.t.verified, 0);
});

test('review #6/#8: subtask dependencies and answers never cross projects', () => {
  const { o } = mk({ s: { plan: () => 'SUBTASK a: A | x | after: q-task' } });
  o.addProject({ id: 'p' }); o.addProject({ id: 'q' });
  o.addAgent({ id: 'e', projectId: 'p' }); o.addAgent({ id: 'qe', projectId: 'q' });
  o.createTask({ id: 'q-task', projectId: 'q', title: 'Q', executorId: 'qe', criteria: ['k'] });
  o.createTask({ id: 'g', projectId: 'p', title: 'G', executorId: 'e', subtasks: [{ key: 'a', title: 'A', criteria: ['x'], after: ['q-task'] }] });
  assert.deepEqual(o.state.tasks['g/a'].dependsOn, [], 'foreign ids in `after` are ignored');
  assert.throws(() => o.enqueue('e', { id: 'x', command: 'x', checklist: ['k'], dependsOn: ['q-task'] }), /cross-project-dependency/);
  const q = o.post({ projectId: 'q', kind: 'request', from: 'qe', to: 'qe', body: '?' });
  o.post({ projectId: 'p', kind: 'answer', from: 'e', replyTo: q.id, body: 'leak' });
  assert.equal(o.state.comms.find((m) => m.id === q.id).state, 'open');
});

test('review #12: criteria ids must be an array (no substring matching)', () => {
  const { o } = liveSetup();
  o.createTask({ id: 't', projectId: 'p', title: 'T', executorId: 'ex', criteria: ['a'] });
  assert.throws(() => o.verifyCriteria('t', 't:c10', { note: 'x' }), /array/);
  assert.throws(() => o.reopenCriteria('t', 't:c1'), /array/);
});

test('review #5: closed work is compacted; accepted roots, criteria and evidence stay', async () => {
  const { o } = mk({ s: {} }, { compactAfterUnits: 20 });
  o.addProject({ id: 'p' }); o.addAgent({ id: 'e', projectId: 'p' }); o.addAgent({ id: 's', role: 'supervisor', projectId: 'p' });
  for (let i = 0; i < 15; i++) o.createTask({ id: `t${i}`, projectId: 'p', title: `T${i}`, executorId: 'e', supervisorId: 's', criteria: ['k'] });
  o.createTask({ id: 'last', projectId: 'p', title: 'last', executorId: 'e', supervisorId: 's', criteria: ['k'], dependsOn: ['t0'] });
  o.start();
  const s = await o.idle();
  assert.ok(Object.keys(s.tasks).length <= 25, `bounded: ${Object.keys(s.tasks).length}`);
  assert.equal(s.progress.overall.percent, 100);
  assert.equal(s.rootStatus.t0, 'accepted');
  assert.ok(s.tasks.t0.compacted >= 1);
  assert.equal(s.tasks.t0.criteria[0].evidence.at(-1).kind, 'supervisor-review');
  assert.equal(s.rootStatus.last, 'accepted', 'dependency on a compacted root still satisfied');
});
