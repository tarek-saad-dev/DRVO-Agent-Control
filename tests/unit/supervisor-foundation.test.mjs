import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Orchestrator, MemoryStore } from '../../src/orchestrator/orchestrator.js';
import { SimulatedTransport } from '../../src/orchestrator/sim-transport.js';

function setup(store = null) {
  const o = new Orchestrator({ transport: new SimulatedTransport(), store });
  o.addProject({ id: 'p' });
  o.addProject({ id: 'other' });
  o.addAgent({ id: 'worker', projectId: 'p', role: 'executor', conversation: { key: 'w', url: 'https://chatgpt.com/c/worker123' } });
  o.addAgent({ id: 'supervisor', projectId: 'p', role: 'supervisor', conversation: { key: 's', url: 'https://chatgpt.com/c/supervisor123' } });
  o.addAgent({ id: 'second', projectId: 'p', role: 'supervisor' });
  o.addAgent({ id: 'peer', projectId: 'p' });
  o.addAgent({ id: 'foreign', projectId: 'other', role: 'supervisor' });
  o.addAgent({ id: 'same-chat', projectId: 'p', role: 'supervisor', conversation: { key: 'alias', url: 'https://chat.openai.com/g/project/c/worker123?x=1' } });
  return o;
}
const create = (o, id, options = {}) => o.createTask({ id, projectId: 'p', title: 'Feature', executorId: 'worker', criteria: ['Test passed'], ...options });

test('worker supervisor default is persisted and copied to newly created tasks, not existing tasks', async () => {
  const store = new MemoryStore();
  const o = setup(store);
  create(o, 'before');
  o.setAgentSupervisor('worker', 'supervisor');
  create(o, 'first');
  create(o, 'explicit-none', { supervisorId: null });
  o.setAgentSupervisor('worker', 'second');
  assert.equal(o.state.tasks.before.supervisorId, null);
  assert.equal(o.state.tasks.first.supervisorId, 'supervisor');
  assert.equal(o.state.tasks['explicit-none'].supervisorId, null);
  await o.flush();
  const restored = await Orchestrator.restore({ store, transport: new SimulatedTransport() });
  assert.equal(restored.state.agents.worker.defaultSupervisorId, 'second');
  create(restored, 'after');
  assert.equal(restored.state.tasks.after.supervisorId, 'second');
  restored.setAgentSupervisor('worker', null);
  create(restored, 'unlinked');
  assert.equal(restored.state.tasks.unlinked.supervisorId, null);
  assert.equal(restored.state.tasks.after.supervisorId, 'second');
});

test('default links reject self, cycles by role, same conversation, and foreign projects', () => {
  const o = setup();
  for (const [id, error] of [['worker', /supervisor-must-differ/], ['peer', /invalid-supervisor/], ['foreign', /cross-project/], ['same-chat', /conversation-must-differ/]]) {
    assert.throws(() => o.setAgentSupervisor('worker', id), error);
  }
  assert.throws(() => o.setAgentSupervisor('supervisor', 'second'), /invalid-worker/);
  assert.equal(o.state.agents.worker.defaultSupervisorId, undefined);
  o.setAgentSupervisor('worker', 'supervisor');
  assert.throws(() => o.updateAgent('supervisor', { role: 'executor' }), /agent-has-supervisor-link/);
  assert.throws(() => o.updateAgent('worker', { projectId: 'other' }), /agent-has-supervisor-link/);
  o.retireAgent('supervisor');
  assert.throws(() => create(o, 'retired-link'), /invalid-supervisor/);
  assert.equal(o.state.tasks['retired-link'], undefined);
  o.setAgentSupervisor('worker', 'second');
  create(o, 'replacement');
  assert.equal(o.state.tasks.replacement.supervisorId, 'second');
});

test('default supervisor reaches the existing review workflow without a second execution engine', async () => {
  const tr = new SimulatedTransport({ supervisor: { review: () => 'APPROVED' } });
  const o = new Orchestrator({ transport: tr });
  o.addProject({ id: 'p' });
  o.addAgent({ id: 'worker', projectId: 'p' });
  o.addAgent({ id: 'supervisor', role: 'supervisor', projectId: 'p' });
  o.setAgentSupervisor('worker', 'supervisor');
  create(o, 'reviewed');
  o.start();
  const s = await o.idle();
  assert.equal(s.tasks.reviewed.approved, true);
  assert.ok(tr.sent.some((x) => x.agentId === 'supervisor'));
  assert.equal(s.tasks.reviewed.criteria[0].state, 'verified');
});
