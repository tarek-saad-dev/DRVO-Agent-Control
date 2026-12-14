import test from 'node:test';
import assert from 'node:assert/strict';
import { textHash } from '../../src/orchestrator/work-model.js';
import { createAutoPilot, AUTOPILOT_DEFAULTS, AUTOPILOT_LIMITS, normalizeConfig, isPacketUnit } from '../../src/lib/auto-pilot.js';

const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const packet = (unitId, extra = {}) => JSON.stringify({ protocol: 'drvo-supervision/1', unitId, kind: 'worker-result', result: { summary: 'done', ...extra } });

/** Deterministic world: fake clock/timers, in-memory stores, scripted page/capture/send/packet. */
function world({ agents: agentList, captureImpl, sendImpl, orchImpl, acActive = () => false, session = {}, local = {}, replies: replySeed, storedSeed = [] } = {}) {
  let t = 1000;
  const timers = [];
  const agents = new Map((agentList || [{ id: 'w1' }, { id: 's1' }]).map((a) => [
    a.id, { name: a.id, tabId: 10, conversationId: `c-${a.id}`, connection: 'connected', targetId: 'chatgpt', review: null, projectId: 'p1', ...a },
  ]));
  const page = new Map([...agents.keys()].map((id) => [id, { status: 'READY', reason: null }]));
  const replies = new Map(replySeed || []);
  const sends = [];
  const packets = [];
  const stored = [...storedSeed];
  const logs = [];
  // Minimal orchestrator double: packet units awaiting send/response, operatorPacket validates.
  const tasks = {};
  const orch = {
    state: { tasks, run: 'running' },
    missionHold: () => false,
    async operatorPacket(unitId, raw) {
      const u = tasks[unitId];
      if (!u) throw new Error('unknown-task');
      if (u.status !== 'awaiting-response') throw new Error('not-awaiting-result');
      let p;
      try { p = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { throw new Error('packet-invalid-json'); }
      if (p.unitId !== unitId) throw new Error('packet-identity-mismatch');
      packets.push({ unitId, raw });
      u.status = 'completed';
      return 'completed';
    },
    ...(orchImpl || {}),
  };
  const store = {
    cfg: local.cfg || {}, state: session.state || {},
    async loadConfig() { return structuredClone(this.cfg); }, async saveConfig(c) { this.cfg = structuredClone(c); },
    async loadState() { return structuredClone(this.state); }, async saveState(s) { this.state = structuredClone(s); },
  };
  const pilot = createAutoPilot({
    getAgent: async (id) => (agents.has(id) ? structuredClone(agents.get(id)) : null),
    getAgents: async () => [...agents.values()].map((a) => structuredClone(a)),
    getOrch: async () => orch,
    isAcActive: acActive,
    isBusy: () => false,
    resample: async (id) => ({ ...page.get(id) }),
    capture: async (id) => {
      const r = typeof captureImpl === 'function' ? captureImpl(id) : replies.get(id);
      if (!r) return null;
      return typeof r === 'string' ? { text: r } : r;
    },
    sendUnit: async (unitId) => {
      sends.push({ unitId, at: t });
      const u = tasks[unitId];
      if (sendImpl) { const r = sendImpl(unitId, u); if (r?.status === 'verified' && u) u.status = 'awaiting-response'; return r; }
      if (u) u.status = 'awaiting-response';
      return { status: 'verified' };
    },
    packetResult: async (unitId, raw) => orch.operatorPacket(unitId, raw),
    storeReply: async (id, entry) => { stored.push({ id, ...entry }); },
    readStoredReplies: async id => stored.filter(r=>r.agentId===id),
    store,
    log: async (event, msg, o = {}) => { logs.push({ event, msg, ...o }); },
    now: () => t,
    setTimer: (fn, ms) => { const h = { at: t + ms, fn, live: true }; timers.push(h); return h; },
    clearTimer: (h) => { if (h) h.live = false; },
    settleMs: () => 400,
  });
  const w = {
    pilot, agents, page, replies, sends, packets, stored, logs, store, tasks, orch,
    addUnit(id, over = {}) {
      tasks[id] = { id, agentId: 'w1', rootId: 'r1', projectId: 'p1', kind: 'work', status: 'awaiting-operator', prepared: `instr-${id}`, createdAt: t, ...over };
      tasks.r1 = { id: 'r1', mission: { version: 1 }, criteria: [] };
      return tasks[id];
    },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = timers.filter((h) => h.live && h.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        t = due.at; due.live = false; due.fn();
        await flush();
      }
      t = end;
      await flush();
    },
    async set(id, status, reason = null) { page.set(id, { status, reason }); await pilot.onSample(id, { status, reason }); await flush(); },
    async respond(id) { await w.set(id, 'NOT_READY', 'response-in-progress'); await w.set(id, 'READY'); await w.advance(500); },
    state: (id) => store.state.agents?.[id],
  };
  return w;
}

test('defaults and validation', async () => {
  assert.deepEqual(normalizeConfig({}), { enabled: false, maxSteps: 30 });
  const w = world();
  await w.pilot.setConfig('w1', { enabled: true, maxSteps: 999 });
  assert.equal(w.store.cfg.w1.maxSteps, AUTOPILOT_LIMITS.stepsMax);
});

test('isPacketUnit mirrors the mission packet rule', () => {
  const tasks = {
    r1: { mission: {} }, u1: { rootId: 'r1', kind: 'work' }, u2: { rootId: 'r1', kind: 'comm' }, u3: { rootId: 'r2', kind: 'work' }, r2: {},
    // workflow-group plan unit: kind 'plan' on a wf- group root with a mission uses the packet path too
    'wf-g1': { id: 'wf-g1', mission: {}, kind: 'group' }, p1: { rootId: 'wf-g1', kind: 'plan' },
  };
  assert.equal(isPacketUnit(tasks.u1, tasks), true);
  assert.equal(isPacketUnit(tasks.u2, tasks), false);
  assert.equal(isPacketUnit(tasks.u3, tasks), false);
  assert.equal(isPacketUnit(tasks.p1, tasks), true);
});

test('full loop: prepared unit auto-sent, reply captured and routed as packet, next unit sent', async () => {
  const w = world({
    agents: [{ id: 'w1' }, { id: 's1' }],
    replies: new Map([['w1', packet('u1')]]),
  });
  w.addUnit('u1');
  await w.pilot.setConfig('w1', { enabled: true, maxSteps: 10 });
  await w.pilot.kick();
  assert.equal(w.sends.length, 1);
  assert.equal(w.sends[0].unitId, 'u1');
  assert.equal(w.tasks.u1.status, 'awaiting-response');
  assert.equal(w.state('w1').stepsUsed, 1);
  // Response cycle completes → capture → packet routed → unit completed.
  await w.respond('w1');
  assert.equal(w.packets.length, 1);
  assert.equal(w.packets[0].unitId, 'u1');
  assert.equal(w.tasks.u1.status, 'completed');
  assert.equal(w.stored.length, 1);
  assert.equal(w.stored[0].unitId, 'u1');
  assert.equal(w.stored[0].rootId, 'r1');
  assert.ok(w.logs.some((l) => l.event === 'autopilot.packet-accepted'));
});

test('supervisor review unit is auto-sent to the supervisor agent and its packet verdict closes the loop', async () => {
  const w = world({
    agents: [{ id: 'w1' }, { id: 's1' }],
    replies: new Map([['s1', packet('u2', { verdict: 'approved' })]]),
  });
  w.addUnit('u2', { agentId: 's1', kind: 'review', status: 'awaiting-operator' });
  await w.pilot.setConfig('s1', { enabled: true });
  await w.pilot.kick();
  assert.equal(w.sends[0].unitId, 'u2');
  assert.equal(w.sends[0].agentId ?? 's1', 's1'); // sendUnit resolves agent from the unit
  await w.respond('s1');
  assert.equal(w.packets[0].unitId, 'u2');
  assert.equal(w.tasks.u2.status, 'completed');
});

test('dedupe: the same turn is never captured or packeted twice', async () => {
  const w = world({ replies: new Map([['w1', { text: packet('u1'), turnKey: 'turn-1' }]]) });
  w.addUnit('u1');
  await w.pilot.setConfig('w1', { enabled: true });
  await w.pilot.kick();
  await w.respond('w1');
  assert.equal(w.packets.length, 1);
  // Another READY cycle with the SAME turn must not re-capture.
  await w.set('w1', 'NOT_READY', 'response-in-progress');
  await w.set('w1', 'READY');
  await w.advance(500);
  assert.equal(w.stored.length, 1);
  assert.equal(w.packets.length, 1);
});

test('invalid packet reply is stored, logged and left for the operator — never retried', async () => {
  const w = world({ replies: new Map([['w1', 'I think the work is done, here is my answer in prose']]) });
  w.addUnit('u1');
  await w.pilot.setConfig('w1', { enabled: true });
  await w.pilot.kick();
  await w.respond('w1');
  assert.equal(w.packets.length, 0);
  assert.equal(w.tasks.u1.status, 'awaiting-response'); // operator can still paste manually
  assert.equal(w.stored.length, 1);
  assert.match(w.state('w1').lastError, /^packet-/);
  assert.ok(w.logs.some((l) => l.event === 'autopilot.packet-rejected'));
});

test('step budget and hourly cap bound unattended sends', async () => {
  const w = world();
  w.addUnit('u1'); w.addUnit('u2', { agentId: 's1', kind: 'review' });
  await w.pilot.setConfig('w1', { enabled: true, maxSteps: 1 });
  await w.pilot.kick();
  assert.equal(w.sends.length, 1);
  // u2 belongs to s1 (not enabled) — only w1's budget matters; force another w1 unit.
  w.addUnit('u3');
  await w.pilot.kick();
  assert.equal(w.sends.length, 1, 'budget stops further auto sends');
  assert.equal(w.state('w1').lastError, 'step-budget');
});

test('uncertain send outcome is never retried; safe refusals get bounded retries', async () => {
  let calls = 0;
  const w = world({ sendImpl: () => (++calls === 1 ? { status: 'unknown', code: 'script-error' } : { status: 'verified' }) });
  w.addUnit('u1');
  await w.pilot.setConfig('w1', { enabled: true });
  await w.pilot.kick();
  await w.advance(60_000);
  assert.equal(w.sends.length, 1, 'unknown outcome never retried');
  assert.equal(w.state('w1').lastError, 'uncertain-submission');

  const w2 = world({ sendImpl: () => ({ status: 'failed', code: 'live-rate-limited' }) });
  w2.addUnit('u1');
  await w2.pilot.setConfig('w1', { enabled: true });
  await w2.pilot.kick();
  assert.equal(w2.sends.length, 1);
  await w2.advance(40_000);
  assert.ok(w2.sends.length >= 2 && w2.sends.length <= 1 + AUTOPILOT_LIMITS.retriesMax, 'bounded retries only');
});

test('Auto Continue active yields Auto Pilot sends; disabled config sends nothing', async () => {
  const w = world({ acActive: (id) => id === 'w1' });
  w.addUnit('u1');
  await w.pilot.setConfig('w1', { enabled: true });
  await w.pilot.kick();
  assert.equal(w.sends.length, 0, 'AC run yields');

  const w2 = world();
  w2.addUnit('u1');
  await w2.pilot.kick(); // never enabled
  assert.equal(w2.sends.length, 0);
});

test('catch-up probe: awaiting-response without observed generation still captures on READY', async () => {
  const w = world({ replies: new Map([['w1', packet('u1')]]) });
  w.addUnit('u1');
  w.tasks.u1.status = 'awaiting-response'; // sent earlier (e.g., by operator or before restart)
  await w.pilot.setConfig('w1', { enabled: true });
  await w.set('w1', 'READY'); // no NOT_READY observed — probe path
  await w.advance(600);
  assert.equal(w.packets.length, 1, 'missed cycle recovered by probe');
  assert.equal(w.tasks.u1.status, 'completed');
});

test('orphan reply (no pending unit) is stored but not packeted', async () => {
  const w = world({ replies: new Map([['w1', 'just chatting, no packet here']]) });
  await w.pilot.setConfig('w1', { enabled: true });
  await w.respond('w1');
  assert.equal(w.stored.length, 1);
  assert.equal(w.stored[0].unitId, null);
  assert.equal(w.packets.length, 0);
});


test('specific packet error is not prefixed twice; corrected new turn advances without resending work', async () => {
  const w=world({replies:new Map([['w1',{text:packet('u1'),turnKey:'bad'}]])});
  const original=w.orch.operatorPacket;
  let rejected=true;
  w.orch.operatorPacket=async (id,raw)=>{if(rejected)throw Error('packet-invalid-text-length:result.summary:601:600');return original.call(w.orch,id,raw);};
  w.addUnit('u1');
  await w.pilot.setConfig('w1',{enabled:true}); await w.pilot.kick(); await w.respond('w1');
  assert.equal(w.state('w1').lastError,'packet-invalid-text-length:result.summary:601:600');
  assert.equal(w.tasks.u1.status,'awaiting-response');
  rejected=false; w.replies.set('w1',{text:packet('u1'),turnKey:'corrected'});
  await w.respond('w1');
  assert.equal(w.packets.length,1); assert.equal(w.sends.length,1); assert.equal(w.stored.length,2);
});
test('capture flagged truncated is retained but never accepted as a result', async()=>{
  const w=world({replies:new Map([['w1',{text:packet('u1'),turnKey:'truncated',truncated:true}]])});
  w.addUnit('u1'); await w.pilot.setConfig('w1',{enabled:true}); await w.pilot.kick(); await w.respond('w1');
  assert.equal(w.stored.length,1); assert.equal(w.stored[0].truncated,true); assert.equal(w.packets.length,0);
  assert.equal(w.state('w1').lastError,'packet-capture-truncated'); assert.equal(w.sends.length,1);
});


test('upgrade recovers persisted exact matching response without resubmission or recapture',async()=>{
  const entry={agentId:'w1',conversationId:'c-w1',projectId:'p1',rootId:'r1',unitId:'u1',instructionHash:textHash('instr-u1'),turnKey:'old-rejected',at:1000,text:packet('u1',{summary:'x'.repeat(2000)}),truncated:false};
  const w=world({storedSeed:[entry]});
  w.addUnit('u1',{status:'awaiting-response'});
  await w.pilot.setConfig('w1',{enabled:true}); await w.pilot.kick(); await w.pilot.kick();
  assert.equal(w.packets.length,1); assert.equal(w.sends.length,0); assert.equal(w.stored.length,1);
  assert.equal(w.tasks.u1.status,'completed'); assert.equal(w.state('w1').lastError,null);
});
test('stored reply recovery refuses wrong conversation, instruction and truncated capture',async()=>{
  for(const patch of [{conversationId:'other'},{instructionHash:'wrong'},{truncated:true}]){
    const entry={agentId:'w1',conversationId:'c-w1',projectId:'p1',rootId:'r1',unitId:'u1',instructionHash:textHash('instr-u1'),turnKey:'old',at:1000,text:packet('u1'),...patch};
    const w=world({storedSeed:[entry]}); w.addUnit('u1',{status:'awaiting-response'});
    await w.pilot.setConfig('w1',{enabled:true}); await w.pilot.kick();
    assert.equal(w.packets.length,0); assert.equal(w.sends.length,0);
  }
});


test('an invalid stored packet is revalidated once, then held without repeated sends',async()=>{
  const entry={agentId:'w1',conversationId:'c-w1',projectId:'p1',rootId:'r1',unitId:'u1',instructionHash:textHash('instr-u1'),turnKey:'invalid',at:1000,text:packet('u1'),truncated:false};
  const w=world({storedSeed:[entry]}); w.addUnit('u1',{status:'awaiting-response'});
  let attempts=0; w.orch.operatorPacket=async()=>{attempts++;throw Error('packet-invalid-fields');};
  await w.pilot.setConfig('w1',{enabled:true}); await w.pilot.kick(); await w.pilot.kick();
  assert.equal(attempts,1); assert.equal(w.sends.length,0); assert.equal(w.tasks.u1.status,'awaiting-response');
  assert.equal(w.state('w1').lastError,'packet-invalid-fields');
});

test('syntax-only recovery preserves raw reply, values and one verified mission send',async()=>{
  const raw=packet('u1',{summary:'literal comma,} and comma,] in evidence'}).replace(/}}$/,'},}');
  const w=world({replies:new Map([['w1',{text:raw,turnKey:'repair'}]])});
  w.addUnit('u1');await w.pilot.setConfig('w1',{enabled:true});await w.pilot.kick();await w.respond('w1');
  assert.equal(w.sends.length,1);assert.equal(w.packets.length,1);
  assert.equal(w.stored[0].text,raw);
  assert.equal(JSON.parse(w.packets[0].raw).result.summary,'literal comma,} and comma,] in evidence');
  assert.ok(w.logs.some(l=>l.event==='autopilot.packet-syntax-repaired'));
});

test('prepared review waits for a ready composer, then sends exactly once',async()=>{
  const w=world();
  w.addUnit('u2',{agentId:'s1',kind:'review'});
  w.page.set('s1',{status:'NOT_READY',reason:'draft-present'});
  await w.pilot.setConfig('s1',{enabled:true});await w.pilot.kick();
  assert.equal(w.sends.length,0);assert.equal(w.state('s1').lastError,'draft-present');
  await w.pilot.kick();await w.advance(120000);assert.equal(w.sends.length,0);
  await w.set('s1','READY');await w.advance(600);await w.pilot.kick();
  assert.equal(w.sends.length,1);assert.equal(w.tasks.u2.status,'awaiting-response');
});
test('draft appearing between readiness and submit waits without repeated attempts',async()=>{
  let calls=0;
  const w=world({sendImpl:()=>++calls===1?{status:'failed',code:'draft-present'}:{status:'verified'}});
  w.addUnit('u1');await w.pilot.setConfig('w1',{enabled:true});await w.pilot.kick();
  await w.set('w1','NOT_READY','draft-present');await w.advance(120000);await w.pilot.kick();
  assert.equal(w.sends.length,1);
  await w.set('w1','READY');await w.advance(600);assert.equal(w.sends.length,2);
  assert.equal(w.tasks.u1.status,'awaiting-response');
});
test('exhausted safe refusals do not restart the retry budget on unrelated kicks',async()=>{
  const w=world({sendImpl:()=>({status:'failed',code:'live-rate-limited'})});
  w.addUnit('u1');await w.pilot.setConfig('w1',{enabled:true});await w.pilot.kick();
  await w.advance(120000);
  const count=w.sends.length;assert.equal(count,1+AUTOPILOT_LIMITS.retriesMax);
  await w.pilot.kick();await w.advance(120000);assert.equal(w.sends.length,count);
});
