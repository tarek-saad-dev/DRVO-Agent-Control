import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyUrl, sameConversation } from '../../src/lib/policy.js';
import { createReadinessMonitor, HINT_TYPE } from '../../src/lib/readiness-monitor.js';
import { attachReadinessObserver, detachReadinessObserver } from '../../src/adapters/readiness-observer.js';

const URL_A = 'https://chatgpt.com/c/aaaa1111';
const URL_B = 'https://chatgpt.com/c/bbbb2222';

function makeAgent(id, tabId, url) {
  return { id, name: id, targetId: 'chatgpt', tabId, conversationUrl: url, connection: 'connected' };
}

function makeAdapter(tabs) {
  const injected = [];
  return {
    injected,
    async getTab(id) { return tabs.get(id) || null; },
    async findTabsByCanonicalUrl(url) {
      const want = classifyUrl(url);
      return [...tabs.values()].filter((t) => sameConversation(classifyUrl(t.url || ''), want));
    },
    async hasPermission() { return true; },
    async runInTab(tabId, fn, args) {
      if (fn === attachReadinessObserver || fn === detachReadinessObserver) {
        injected.push({ tabId, detach: fn === detachReadinessObserver, args });
        return { attached: true };
      }
      throw new Error('unexpected runInTab target');
    },
    async focusTab() {},
  };
}

function makeMonitor({ agents, adapter, sample }) {
  const published = [];
  const sampleCalls = [];
  const monitor = createReadinessMonitor({
    adapter,
    getAgents: async () => agents,
    getAgent: async (id) => agents.find((a) => a.id === id) || null,
    isBusy: () => false,
    publish: async (map) => { published.push(structuredClone(map)); },
    sample: sample || (async (agentId) => { sampleCalls.push(agentId); return 'READY'; }),
  });
  return { monitor, published, sampleCalls };
}

const senderFor = (tabId, url) => ({ id: 'ext', url: 'chrome-extension://x/', tab: { id: tabId, url } });
const hintFor = (token, url) => ({ type: HINT_TYPE, token, path: new URL(url).pathname, origin: new URL(url).origin });
const lastStatus = (published, agentId) => published.at(-1)?.[agentId]?.status;

test('automatic readiness: attach samples once, hints drive READY → NOT_READY → READY', async () => {
  const agent = makeAgent('a1', 10, URL_A);
  const tabs = new Map([[10, { id: 10, url: URL_A, status: 'complete' }]]);
  const adapter = makeAdapter(tabs);
  const queue = ['READY', 'NOT_READY', 'READY'];
  const calls = [];
  const { monitor, published } = makeMonitor({
    agents: [agent], adapter,
    sample: async (id) => { calls.push(id); return queue.shift() ?? 'READY'; },
  });

  const r = await monitor.attach(agent);
  assert.equal(r.ok, true);
  assert.equal(adapter.injected.filter((i) => !i.detach).length, 1);
  assert.equal(lastStatus(published, 'a1'), 'READY');

  const token = monitor.sessions.get('a1').token;
  await monitor.onHint(hintFor(token, URL_A), senderFor(10, URL_A));
  assert.equal(lastStatus(published, 'a1'), 'NOT_READY');
  await monitor.onHint(hintFor(token, URL_A), senderFor(10, URL_A));
  assert.equal(lastStatus(published, 'a1'), 'READY');
  assert.deepEqual(calls, ['a1', 'a1', 'a1']);
});

test('agents are monitored independently: a hint resamples only its own agent', async () => {
  const a = makeAgent('a1', 10, URL_A);
  const b = makeAgent('a2', 20, URL_B);
  const tabs = new Map([
    [10, { id: 10, url: URL_A, status: 'complete' }],
    [20, { id: 20, url: URL_B, status: 'complete' }],
  ]);
  const adapter = makeAdapter(tabs);
  const byAgent = { a1: ['READY', 'NOT_READY'], a2: ['NOT_READY', 'READY'] };
  const calls = [];
  const { monitor, published } = makeMonitor({
    agents: [a, b], adapter,
    sample: async (id) => { calls.push(id); return (byAgent[id] || ['UNKNOWN']).shift() ?? 'UNKNOWN'; },
  });

  await monitor.attach(a);
  await monitor.attach(b);
  assert.equal(lastStatus(published, 'a1'), 'READY');
  assert.equal(lastStatus(published, 'a2'), 'NOT_READY');

  calls.length = 0;
  const tokenA = monitor.sessions.get('a1').token;
  await monitor.onHint(hintFor(tokenA, URL_A), senderFor(10, URL_A));
  assert.deepEqual(calls, ['a1']); // b was not resampled
  assert.equal(lastStatus(published, 'a1'), 'NOT_READY');
  assert.equal(lastStatus(published, 'a2'), 'NOT_READY'); // unchanged
});

test('stale tokens and foreign senders are ignored; a mismatched hint detaches the session', async () => {
  const agent = makeAgent('a1', 10, URL_A);
  const tabs = new Map([[10, { id: 10, url: URL_A, status: 'complete' }]]);
  const adapter = makeAdapter(tabs);
  let samples = 0;
  const { monitor, published } = makeMonitor({
    agents: [agent], adapter,
    sample: async () => { samples++; return 'READY'; },
  });
  await monitor.attach(agent);
  const token = monitor.sessions.get('a1').token;

  // Unknown token: ignored entirely.
  await monitor.onHint(hintFor('bogus:1', URL_A), senderFor(10, URL_A));
  assert.equal(samples, 1);
  assert.ok(monitor.sessions.has('a1'));

  // Right token, wrong tab: session dropped (paranoid anti-spoof).
  await monitor.onHint(hintFor(token, URL_A), senderFor(99, URL_A));
  assert.ok(!monitor.sessions.has('a1'));
  assert.equal(lastStatus(published, 'a1'), undefined);
});

test('duplicate attach keeps one session and re-injects (recovers lost observers)', async () => {
  const agent = makeAgent('a1', 10, URL_A);
  const tabs = new Map([[10, { id: 10, url: URL_A, status: 'complete' }]]);
  const adapter = makeAdapter(tabs);
  const { monitor } = makeMonitor({ agents: [agent], adapter });

  await monitor.attach(agent);
  const first = await monitor.attach(agent);
  assert.equal(first.duplicate, true);
  assert.equal(first.token, monitor.sessions.get('a1').token);
  assert.equal(monitor.sessions.size, 1);
  assert.equal(adapter.injected.filter((i) => !i.detach).length, 2); // initial + idempotent re-inject
});

test('failed injection reports observer-unavailable and is retried on the next attach', async () => {
  const agent = makeAgent('a1', 10, URL_A);
  const tabs = new Map([[10, { id: 10, url: URL_A, status: 'complete' }]]);
  const adapter = makeAdapter(tabs);
  let failInject = true;
  const orig = adapter.runInTab;
  adapter.runInTab = async (tabId, fn, args) => {
    if (failInject && (fn === attachReadinessObserver || fn === detachReadinessObserver)) throw new Error('Cannot access');
    return orig(tabId, fn, args);
  };
  const { monitor } = makeMonitor({ agents: [agent], adapter });

  const bad = await monitor.attach(agent);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'observer-unavailable');

  failInject = false;
  const retry = await monitor.attach(agent); // same binding → duplicate path must retry injection
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
});

test('sync detaches removed/disconnected agents and tab removal drops the session', async () => {
  const agent = makeAgent('a1', 10, URL_A);
  const other = makeAgent('a2', 20, URL_B);
  const tabs = new Map([
    [10, { id: 10, url: URL_A, status: 'complete' }],
    [20, { id: 20, url: URL_B, status: 'complete' }],
  ]);
  const adapter = makeAdapter(tabs);
  let agents = [agent, other];
  const pub2 = [];
  const m2 = createReadinessMonitor({
    adapter,
    getAgents: async () => agents,
    getAgent: async (id) => agents.find((a) => a.id === id) || null,
    isBusy: () => false,
    publish: async (map) => { pub2.push(structuredClone(map)); },
    sample: async () => 'READY',
  });

  await m2.attach(agent);
  await m2.attach(other);
  assert.equal(m2.sessions.size, 2);

  agents = [other]; // a1 removed from the registry
  await m2.sync();
  assert.ok(!m2.sessions.has('a1'));
  assert.ok(m2.sessions.has('a2'));
  assert.equal(pub2.at(-1)?.a1, undefined);

  await m2.onTabRemoved(20);
  assert.equal(m2.sessions.size, 0);
});

test('v0.2.5: every sample reaches onSample with its reason; a hint during an in-flight sample is answered by one more sample', async () => {
  const agent = makeAgent('a1', 10, URL_A);
  const tabs = new Map([[10, { id: 10, url: URL_A, status: 'complete' }]]);
  const adapter = makeAdapter(tabs);
  const seen = [];
  let release;
  const results = [{ status: 'READY', reason: null }, { status: 'NOT_READY', reason: 'response-in-progress' }, { status: 'READY', reason: null }];
  let calls = 0;
  const monitor = createReadinessMonitor({
    adapter, getAgents: async () => [agent], getAgent: async () => agent, isBusy: () => false,
    publish: async () => {},
    sample: async () => { calls++; if (calls === 2) await new Promise((r) => { release = r; }); return results[calls - 1]; },
    onSample: (id, s) => seen.push(`${s.status}:${s.reason}`),
  });
  await monitor.attach(agent);
  const token = monitor.sessions.get('a1').token;
  const p1 = monitor.onHint(hintFor(token, URL_A), senderFor(10, URL_A)); // sample 2 blocks
  await new Promise((r) => setImmediate(r));
  const p2 = monitor.onHint(hintFor(token, URL_A), senderFor(10, URL_A)); // coalesced → dirty
  release();
  await Promise.all([p1, p2]);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 3, 'one extra sample answers the coalesced hint');
  assert.deepEqual(seen, ['READY:null', 'NOT_READY:response-in-progress', 'READY:null']);
  assert.equal(monitor.current('a1').status, 'READY');
  assert.deepEqual(await monitor.sampleNow('missing'), { status: 'UNKNOWN', reason: 'not-monitored' });
});

test('v0.2.5: an orphan hint (worker restarted, token unknown) triggers the re-attach hook only; detach reports UNKNOWN', async () => {
  const agent = makeAgent('a1', 10, URL_A);
  const tabs = new Map([[10, { id: 10, url: URL_A, status: 'complete' }]]);
  const adapter = makeAdapter(tabs);
  let orphans = 0; const seen = [];
  const monitor = createReadinessMonitor({
    adapter, getAgents: async () => [agent], getAgent: async () => agent, isBusy: () => false,
    publish: async () => {}, sample: async () => 'READY',
    onOrphanHint: () => { orphans++; }, onSample: (id, s) => seen.push(s.reason),
  });
  await monitor.onHint(hintFor('a1:old', URL_A), senderFor(10, URL_A));
  assert.equal(orphans, 1);
  await monitor.attach(agent);
  await monitor.detach('a1');
  await new Promise((r) => setImmediate(r));
  assert.equal(seen.at(-1), 'observer-detached');
});

test('relay observer preserves opaque turn aliases through sampling and notification',async()=>{
  const agent=makeAgent('a1',10,URL_A);
  const adapter=makeAdapter(new Map([[10,{id:10,url:URL_A,status:'complete'}]]));
  const seen=[];
  const monitor=createReadinessMonitor({adapter,getAgents:async()=>[agent],getAgent:async()=>agent,isBusy:()=>false,
    publish:async()=>{},turnIdentity:()=>true, sample:async()=>({status:'READY',latestUserTurnId:'stable',latestUserTurnAliases:['stable','optimistic',null],latestAssistantTurnId:'reply',latestAssistantTurnAliases:['reply','reply-stable',17]}),
    onSample:(id,s)=>seen.push(s)});
  await monitor.attach(agent);
  const result=await monitor.sampleNow(agent.id);
  assert.deepEqual(result.latestUserTurnAliases,['stable','optimistic']);
  assert.deepEqual(result.latestAssistantTurnAliases,['reply','reply-stable']);
  assert.deepEqual(seen.at(-1).latestUserTurnAliases,['stable','optimistic']);
  assert.deepEqual(seen.at(-1).latestAssistantTurnAliases,['reply','reply-stable']);
  await monitor.detach(agent.id);
});
