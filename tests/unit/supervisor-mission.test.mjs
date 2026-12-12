import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Orchestrator, MemoryStore } from '../../src/orchestrator/orchestrator.js';
import { SimulatedTransport } from '../../src/orchestrator/sim-transport.js';
import { normalizeMission, buildInstruction } from '../../src/orchestrator/work-model.js';

const input = { objective: 'Fix checkout', scope: 'Booking calculations', outOfScope: 'Infrastructure changes', instructions: 'Verify tests before completion', authority: 'Request in-scope corrections' };
function setup(store) {
  const o = new Orchestrator({ transport: new SimulatedTransport(), store });
  o.addProject({ id: 'p' });
  o.addAgent({ id: 'w', role: 'executor', projectId: 'p' });
  o.addAgent({ id: 's', role: 'supervisor', projectId: 'p' });
  o.setAgentSupervisor('w', 's');
  return o;
}
const spec = (mission = input) => ({ id: 'task', projectId: 'p', title: 'Checkout', executorId: 'w', criteria: ['Test passed'], mission });
test('owner mission is normalized and rejects incomplete or oversized contracts', () => {
  assert.equal(normalizeMission({}), null);
  assert.throws(() => normalizeMission({ objective: 'Goal' }), /mission-objective-and-scope-required/);
  assert.throws(() => normalizeMission({ ...input, scope: 'x'.repeat(501) }), /mission-field-too-long/);
  assert.throws(() => normalizeMission({ objective: 'a'.repeat(500), scope: 'b'.repeat(500), instructions: 'c'.repeat(500) }), /mission-too-long/);
  assert.equal(normalizeMission({ ...input, version: 20 }).version, 1);
});
test('mission is persisted, copied, protected from edits and requires a supervisor', async () => {
  const store = new MemoryStore();
  const o = setup(store);
  assert.throws(() => o.createTask({ ...spec(), supervisorId: null }), /mission-supervisor-required/);
  const draft = { ...input };
  assert.equal(o.createTask(spec(draft)).accepted, true);
  draft.scope = 'Unrelated project';
  assert.equal(o.state.tasks.task.mission.scope, input.scope);
  assert.throws(() => o.updateTask('task', { mission: draft }), /mission-contract-immutable/);
  assert.throws(() => o.updateTask('task', { supervisorId: null }), /mission-supervisor-required/);
  await o.flush();
  const restored = await Orchestrator.restore({ store, transport: new SimulatedTransport() });
  assert.deepEqual(restored.state.tasks.task.mission, normalizeMission(input));
  assert.deepEqual(restored.checkpoint('s').tasks.find(t => t.rootId === 'task').mission, normalizeMission(input));
  assert.match(restored.handover('w'), /Infrastructure changes/);
});
test('mission remains visible in work, review and plan instructions', () => {
  const root = { title: 'Checkout', mission: normalizeMission(input), requirements: '', criteria: [{ id: 'c', text: 'Test passed' }], tests: [], refs: {} };
  for (const kind of ['work', 'review', 'plan']) {
    const instruction = buildInstruction({ id: 'unit', kind, checklist: [{ text: 'Test passed' }], reviewCriteria: ['c'] }, { root, agentName: 'Test' });
    assert.match(instruction, /Objective: Fix checkout/);
    assert.match(instruction, /Out of scope: Infrastructure changes/);
    assert.match(instruction, /Supervisor authority: Request in-scope corrections/);
    assert.ok(instruction.length <= 4000);
  }
});
test('group children inherit the owner mission', () => {
  const o = setup();
  o.createTask({ ...spec(), subtasks: [{ key: 'a', title: 'Calculate', criteria: ['Correct price'] }] });
  assert.deepEqual(o.state.tasks['task/a'].mission, normalizeMission(input));
});