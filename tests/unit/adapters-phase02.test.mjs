// Phase 02 adapter capability enforcement, official API interface, project-conversation binding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTERS, CAPABILITIES, supports, capabilityCell, OfficialApiAdapter } from '../../src/adapters/capabilities.js';
import { Orchestrator, RoutingTransport } from '../../src/orchestrator/orchestrator.js';
import { SimulatedTransport } from '../../src/orchestrator/sim-transport.js';
import { sameConversation, classifyUrl } from '../../src/lib/policy.js';
import { resolveBinding } from '../../src/lib/binding.js';

test('every adapter declares every capability; ChatGPT web is operator-mediated, never autonomous', () => {
  for (const a of Object.values(ADAPTERS)) for (const c of CAPABILITIES) assert.ok(a.capabilities[c.id], `${a.id}.${c.id}`);
  assert.equal(supports('chrome-chatgpt', 'autonomousExecution'), false);
  // Bounded last-reply capture for Auto Pilot is declared; task steps stay operator-mediated.
  assert.equal(supports('chrome-chatgpt', 'readResponse'), true);
  assert.equal(supports('chrome-chatgpt', 'preparedInstructions'), true);
  assert.equal(capabilityCell('chrome-chatgpt', 'preparedInstructions').text, 'Supported · approval: per-send');
  assert.equal(capabilityCell('chrome-chatgpt', 'agentCommunication').cls, 'yes');
  assert.equal(supports('official-api', 'submitCommand'), false);
  for (const c of CAPABILITIES) assert.equal(capabilityCell('official-api', c.id).available, false, `official-api ${c.id} never shown as available`);
});

test('official API adapter: optional, inert, never usable as an orchestration transport in this build', async () => {
  const api = new OfficialApiAdapter({ enabled: true, costAuthorized: true, credentials: 'x' });
  for (const m of ['estimateCost', 'createConversation', 'dispatch', 'awaitResponse']) await assert.rejects(api[m](), /official-api-not-configured/);
  assert.throws(() => new Orchestrator({ transport: api }), /simulated/);
  assert.throws(() => new Orchestrator({ transport: new RoutingTransport({ 'mock-virtual': new SimulatedTransport(), 'official-api': api }) }), /simulated/);
  // engine works without it (transport independence)
  const o = new Orchestrator({ transport: new RoutingTransport({ 'mock-virtual': new SimulatedTransport() }) });
  o.addProject({ id: 'p' });
  o.addAgent({ id: 'api-agent', projectId: 'p', adapterId: 'official-api' });
  o.createTask({ id: 't', projectId: 'p', title: 'x', executorId: 'api-agent', criteria: ['k'] });
  o.start();
  assert.equal(o.state.tasks.t.status, 'awaiting-operator', 'a non-autonomous adapter is never dispatched');
});

test('the engine refuses to dispatch to an adapter without autonomous execution even if a route exists', async () => {
  const fake = { simulated: true, calls: 0, async dispatch() { this.calls++; return { status: 'sent' }; }, async awaitResponse() { return { state: 'complete', text: 'DONE: k' }; } };
  const o = new Orchestrator({ transport: new RoutingTransport({ 'chrome-chatgpt': fake, 'mock-virtual': new SimulatedTransport() }) });
  o.addProject({ id: 'p' });
  o.addAgent({ id: 'live', projectId: 'p', adapterId: 'chrome-chatgpt' });
  o.createTask({ id: 't', projectId: 'p', title: 'x', executorId: 'live', criteria: ['k'] });
  o.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fake.calls, 0);
  assert.equal(o.state.tasks.t.status, 'awaiting-operator');
});

test('conversation identity: exact id match; project path changes are followed, other conversations never', async () => {
  const plain = 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001';
  const inProject = 'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-drvo-test/c/00000000-0000-4000-8000-000000000001';
  const renamed = 'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-renamed/c/00000000-0000-4000-8000-000000000001';
  const other = 'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-drvo-test/c/00000000-0000-4000-8000-000000000002';
  assert.equal(classifyUrl(inProject).conversationId, '00000000-0000-4000-8000-000000000001');
  assert.ok(sameConversation(plain, inProject));
  assert.ok(sameConversation(inProject, renamed));
  assert.ok(!sameConversation(inProject, other));
  assert.ok(!sameConversation(plain, 'http://127.0.0.1:4173/mock/c/00000000-0000-4000-8000-000000000001'));
  const tabs = [{ id: 5, url: renamed, status: 'complete' }, { id: 6, url: other, status: 'complete' }];
  const adapter = {
    getTab: async (id) => tabs.find((t) => t.id === id) || null,
    findTabsByCanonicalUrl: async (u) => tabs.filter((t) => sameConversation(t.url, u)),
  };
  const b = await resolveBinding({ tabId: 5, conversationUrl: inProject }, adapter);
  assert.deepEqual([b.ok, b.tab.id, b.canonicalUrl], [true, 5, renamed]);
  const r = await resolveBinding({ tabId: 99, conversationUrl: plain }, adapter);
  assert.deepEqual([r.ok, r.tab.id, r.restored], [true, 5, true], 'restored to the moved conversation, never to the other one');
  const n = await resolveBinding({ tabId: 6, conversationUrl: plain }, { ...adapter, findTabsByCanonicalUrl: async () => [] });
  assert.equal(n.code, 'url-changed', 'a tab with a different conversation is never accepted');
});
