import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutoContinue, AC_DEFAULTS, AC_LIMITS, normalizeConfig, rolloverText } from '../../src/lib/auto-continue.js';
import { supports } from '../../src/adapters/capabilities.js';

const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** Deterministic world: fake clock + timers, in-memory stores, a scripted conversation page. */
function world({ agents: agentList, mode = 'continue', submitImpl, sendGate, rolloverImpl, session = {}, local = {}, runtimeVersion = 'dev' } = {}) {
  let t = 1000;
  const timers = [];
  const agents = new Map((agentList || [{ id: 'a1' }]).map((a) => [a.id, { tabId: 10, conversationId: `c-${a.id}`, connection: 'connected', targetId: 'mock', review: null, ...a }]));
  const page = new Map([...agents.keys()].map((id) => [id, { status: 'READY', reason: null }]));
  const submits = [];
  const logs = [];
  const store = {
    cfg: local.cfg || {}, runs: session.runs || {}, marker: local.marker || [],
    async loadConfig() { return structuredClone(this.cfg); }, async saveConfig(c) { this.cfg = structuredClone(c); },
    async loadRuns() { return structuredClone(this.runs); }, async saveRuns(r) { this.runs = structuredClone(r); },
    async loadMarker() { return [...this.marker]; }, async saveMarker(m) { this.marker = [...m]; },
  };
  const ac = createAutoContinue({
    getAgent: async (id) => (agents.has(id) ? structuredClone(agents.get(id)) : null),
    modeFor: (a) => (typeof mode === 'function' ? mode(a) : mode),
    sendGate, runtimeVersion,
    submit: async (id, prompt) => {
      submits.push({ id, prompt, at: t });
      return submitImpl ? submitImpl(id, prompt) : { status: 'verified' };
    },
    resample: async (id) => ({ ...page.get(id) }),
    rollover: rolloverImpl ? (id, prompt) => rolloverImpl(id, prompt, agents, page) : null,
    store,
    log: async (event, msg, o = {}) => { logs.push({ event, msg, ...o }); },
    now: () => t,
    setTimer: (fn, ms) => { const h = { at: t + ms, fn, live: true }; timers.push(h); return h; },
    clearTimer: (h) => { if (h) h.live = false; },
    settleMs: () => 500,
    timing: { unknownConfirmMs: 300, evidenceTimeoutMs: 5000 },
  });
  const w = {
    ac, agents, page, submits, logs, store,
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
    /** The page changes; the monitor delivers the sample. */
    async set(id, status, reason = null) { page.set(id, { status, reason }); await ac.onSample(id, { status, reason }); await flush(); },
    /** One full response: generation starts, then finishes and stays READY past the settle time. */
    async respond(id) { await w.set(id, 'NOT_READY', 'response-in-progress'); await w.set(id, 'READY'); await w.advance(600); },
    async operatorSend(id, command = 'Instruction', result = { status: 'verified' }) { await ac.onSubmission(id, result, { command, source: 'operator' }); await flush(); },
    run: (id = 'a1') => store.runs[id],
  };
  return w;
}

async function started(opts = {}, cfg = { enabled: true, maxCycles: 3 }) {
  const w = world(opts);
  for (const id of w.agents.keys()) { await w.ac.setConfig(id, cfg); await w.ac.start(id); }
  return w;
}

test('defaults: disabled, prompt "كمل تنفيذ", 5 cycles; validation', async () => {
  assert.deepEqual(normalizeConfig({}), { enabled: false, prompt: 'كمل تنفيذ', maxCycles: 5 });
  assert.equal(AC_DEFAULTS.prompt, 'كمل تنفيذ');
  const w = world();
  await assert.rejects(w.ac.start('a1'), /autocontinue-disabled/); // disabled by default
  await assert.rejects(w.ac.setConfig('a1', { prompt: '   ' }), /autocontinue-prompt-empty/);
  assert.equal((await w.ac.setConfig('a1', { maxCycles: 999 })).maxCycles, 50);
  assert.equal((await w.ac.setConfig('a1', { maxCycles: 0 })).maxCycles, 1);
  await w.ac.setConfig('a1', { enabled: true, prompt: 'continue please', maxCycles: 2 });
  await w.ac.start('a1');
  await assert.rejects(w.ac.setConfig('a1', { prompt: 'other' }), /autocontinue-active/);
  await assert.rejects(w.ac.start('a1'), /already-running/);
});

test('mock adapter: full automatic loop — exactly one continuation per verified cycle, stops at the cycle limit', async () => {
  const w = await started();
  await w.operatorSend('a1');                 // cycle 1 begins with the operator's verified instruction
  await w.respond('a1');                      // NOT_READY (generating) → READY (settled)
  assert.equal(w.submits.length, 1);
  assert.equal(w.submits[0].prompt, 'كمل تنفيذ');
  assert.equal(w.run().cycles, 1);
  await w.respond('a1');                      // cycle 2 (the continuation) completes
  assert.equal(w.submits.length, 2);
  await w.respond('a1');                      // cycle 3 completes → limit
  assert.equal(w.submits.length, 2, 'no continuation after the last cycle');
  assert.equal(w.run().status, 'completed');
  assert.equal(w.run().stopReason, 'cycle-limit');
  assert.equal(w.run().cycles, 3);
  assert.equal(w.run().continuations, 2);
  await w.respond('a1');
  assert.equal(w.submits.length, 2, 'completed runs never send');
});

test('remaining READY never triggers a continuation; a new execution cycle is required', async () => {
  const w = await started();
  for (let i = 0; i < 5; i++) { await w.set('a1', 'READY'); await w.advance(1000); }
  assert.equal(w.submits.length, 0);
  await w.operatorSend('a1');
  await w.respond('a1');
  assert.equal(w.submits.length, 1);
  for (let i = 0; i < 5; i++) { await w.set('a1', 'READY'); await w.advance(1000); }
  assert.equal(w.submits.length, 1, 'still one: the continuation cycle has not produced a response yet');
});

test('no false-ready continuation: READY without generation evidence never continues and the run stops', async () => {
  const w = await started();
  await w.operatorSend('a1');
  await w.set('a1', 'READY');                 // gap right after the send, before the Stop control appears
  await w.advance(4000);
  assert.equal(w.submits.length, 0);
  await w.advance(2000);                      // evidence timeout
  assert.equal(w.run().status, 'stopped');
  assert.equal(w.run().stopReason, 'cycle-not-observed');
  assert.equal(w.submits.length, 0);
});

test('READY must hold for the settle time; a flicker back to generating restarts the wait', async () => {
  const w = await started();
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'response-in-progress');
  await w.set('a1', 'READY');
  await w.advance(200);
  await w.set('a1', 'NOT_READY', 'response-in-progress');   // response resumed
  await w.advance(1000);
  assert.equal(w.submits.length, 0);
  await w.set('a1', 'READY');
  await w.set('a1', 'READY');                 // duplicate READY samples during settling
  await w.advance(600);
  assert.equal(w.submits.length, 1, 'exactly one continuation');
});

test('no continuation after Stop or Pause; Resume waits for a fresh verified cycle', async () => {
  const w = await started();
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'response-in-progress');
  await w.ac.pause('a1');
  await w.set('a1', 'READY'); await w.advance(1000);
  assert.equal(w.submits.length, 0);
  await w.ac.resume('a1');
  await w.set('a1', 'READY'); await w.advance(1000);
  assert.equal(w.submits.length, 0, 'resume never acts on the cycle that finished during the pause');
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'response-in-progress');
  await w.ac.stop('a1');
  await w.set('a1', 'READY'); await w.advance(1000);
  assert.equal(w.submits.length, 0);
  assert.equal(w.run().status, 'stopped');
  assert.equal(w.run().stopReason, 'operator');
});

test('Stop during settling cancels the pending continuation', async () => {
  const w = await started();
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'response-in-progress');
  await w.set('a1', 'READY');                 // settling
  await w.ac.stop('a1');
  await w.advance(2000);
  assert.equal(w.submits.length, 0);
});

test('disabling Auto Continue stops the run immediately', async () => {
  const w = await started();
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'response-in-progress');
  await w.ac.setConfig('a1', { enabled: false });
  await w.set('a1', 'READY'); await w.advance(1000);
  assert.equal(w.submits.length, 0);
  assert.equal(w.run().stopReason, 'disabled');
});

test('multiple agents run independently', async () => {
  const w = await started({ agents: [{ id: 'a1' }, { id: 'a2', tabId: 20 }] });
  await w.operatorSend('a1');
  await w.respond('a1');
  assert.deepEqual(w.submits.map((s) => s.id), ['a1']);
  assert.equal(w.run('a2').cycles, 0);
  await w.ac.stop('a1');
  await w.operatorSend('a2');
  await w.respond('a2');
  assert.deepEqual(w.submits.map((s) => s.id), ['a1', 'a2']);
  assert.equal(w.run('a1').status, 'stopped');
  assert.equal(w.run('a2').status, 'running');
});

test('binding change, removal or review stops the run', async () => {
  const w = await started({ agents: [{ id: 'a1' }, { id: 'a2', tabId: 20 }, { id: 'a3', tabId: 30 }] });
  w.agents.get('a1').conversationId = 'other';
  await w.ac.onAgentChanged('a1');
  w.agents.delete('a2');
  await w.ac.onAgentChanged('a2');
  w.agents.get('a3').review = { reason: 'x' };
  await w.ac.onAgentChanged('a3');
  assert.equal(w.run('a1').stopReason, 'binding-changed');
  assert.equal(w.run('a2').stopReason, 'agent-removed');
  assert.equal(w.run('a3').stopReason, 'review-required');
});

test('binding checked again before every continuation (tab changed during the cycle)', async () => {
  const w = await started();
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'response-in-progress');
  w.agents.get('a1').tabId = 99;               // registry moved the binding without an event
  await w.set('a1', 'READY'); await w.advance(600);
  assert.equal(w.submits.length, 0);
  assert.equal(w.run().stopReason, 'binding-changed');
});

test('uncertain automatic submission: stops and is never retried', async () => {
  const w = await started({ submitImpl: () => ({ status: 'unknown', code: 'unknown-outcome' }) });
  await w.operatorSend('a1');
  await w.respond('a1');
  assert.equal(w.submits.length, 1);
  assert.equal(w.run().stopReason, 'uncertain-submission');
  await w.respond('a1'); await w.respond('a1');
  assert.equal(w.submits.length, 1);
});

test('uncertain operator submission also stops the run', async () => {
  const w = await started();
  await w.operatorSend('a1', 'Instruction', { status: 'unknown', code: 'unknown-outcome' });
  assert.equal(w.run().stopReason, 'uncertain-submission');
});

test('draft protection: an unsent draft stops the run; the engine refusal is not retried', async () => {
  const w = await started();
  await w.operatorSend('a1');
  const draft = { textbox: '#prompt-textarea', cleanedTextLength: 13, attachmentCount: 0, reason: 'composer-text', detector: 'preflight' };
  await w.ac.onSample('a1', { status: 'NOT_READY', reason: 'draft-present', draft });
  assert.equal(w.run().stopReason, 'draft-present');
  const diagnostic = (logs) => logs.find((entry) => entry.event === 'autocontinue.draft-diagnostic')?.data;
  const expected = { ...draft, stoppedBy: 'handleSample → stopRun', runId: w.run().runId };
  assert.deepEqual(diagnostic(w.logs), { ...expected, state: 'new' });
  const restored = world({ session: { runs: w.store.runs } });
  await restored.ac.ready();
  assert.deepEqual(diagnostic(restored.logs), { ...expected, state: 'restored' });

  const w2 = await started({ submitImpl: () => ({ status: 'failed', code: 'draft-present' }) });
  await w2.operatorSend('a1');
  await w2.respond('a1');
  assert.equal(w2.submits.length, 1);
  assert.equal(w2.run().stopReason, 'draft-present');
});

test('usage limits and errors stop the run', async () => {
  for (const [reason, stop] of [['usage-limit', 'usage-limit'], ['conversation-limit', 'conversation-limit'], ['network-offline', 'network-offline'], ['signed-out', 'signed-out']]) {
    const w = await started();
    await w.operatorSend('a1');
    await w.set('a1', 'NOT_READY', reason);
    assert.equal(w.run().stopReason, stop, reason);
  }
  const w = await started({ submitImpl: () => ({ status: 'failed', code: 'response-in-progress' }) });
  await w.operatorSend('a1');
  await w.respond('a1');
  assert.equal(w.run().stopReason, 'submission-failed');
  assert.equal(w.submits.length, 1);
});

test('UNKNOWN freezes at once and stops when confirmed; a transient UNKNOWN does not', async () => {
  const w = await started();
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'response-in-progress');
  await w.set('a1', 'UNKNOWN', 'idle-control-missing');
  await w.advance(400);
  assert.equal(w.run().stopReason, 'unknown');
  assert.equal(w.submits.length, 0);

  const w2 = await started();
  await w2.operatorSend('a1');
  await w2.set('a1', 'NOT_READY', 'response-in-progress');
  await w2.ac.onSample('a1', { status: 'UNKNOWN', reason: 'idle-control-missing' }); // transient frame
  w2.page.set('a1', { status: 'READY', reason: null });
  await w2.set('a1', 'READY');
  await w2.advance(1000);
  assert.equal(w2.run().status, 'running');
  assert.equal(w2.submits.length, 1);
});

test('UNKNOWN during settling never completes the cycle', async () => {
  const w = await started();
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'response-in-progress');
  await w.set('a1', 'READY');
  await w.set('a1', 'UNKNOWN', 'binding-changed');
  await w.advance(1000);
  assert.equal(w.submits.length, 0);
  assert.equal(w.run().stopReason, 'unknown');
});

test('capability enforcement: adapters without unattendedSubmission (prepare mode) never submit; they stage the prompt and await approval', async () => {
  assert.equal(supports('chrome-chatgpt', 'unattendedSubmission'), false);
  const w = await started({ mode: 'prepare', agents: [{ id: 'a1', targetId: 'chatgpt' }] });
  await w.operatorSend('a1');
  await w.respond('a1');
  assert.equal(w.submits.length, 0, 'nothing sent');
  assert.equal(w.run().phase, 'awaiting-approval');
  assert.equal(w.run().staged.prompt, 'كمل تنفيذ');
  await w.set('a1', 'READY'); await w.advance(1000);
  assert.equal(w.run().phase, 'awaiting-approval', 'still waiting for the operator');
  // The operator approves and sends the staged prompt with the existing controls.
  await w.operatorSend('a1', 'كمل تنفيذ');
  assert.equal(w.run().phase, 'in-cycle');
  assert.equal(w.run().continuations, 1);
  assert.equal(w.run().staged, null);
  await w.respond('a1');
  assert.equal(w.run().cycles, 2);
  assert.equal(w.submits.length, 0);
});

test('prepare mode: a response started directly in ChatGPT counts as an observed cycle (still only prepares)', async () => {
  const w = await started({ mode: 'prepare', agents: [{ id: 'a1', targetId: 'chatgpt' }] });
  await w.respond('a1');
  assert.equal(w.run().phase, 'awaiting-approval');
  assert.equal(w.submits.length, 0);
});

test('prepare mode: READY conversation stages the initial prompt immediately on start (no waiting-cycle deadlock)', async () => {
  const w = await started({ mode: 'prepare', agents: [{ id: 'a1', targetId: 'chatgpt' }] });
  // The page starts READY. After start(), refreshFromSample fires asynchronously.
  await w.advance(100);
  assert.equal(w.run().phase, 'awaiting-approval', `phase should be awaiting-approval, got ${w.run().phase}`);
  assert.equal(w.run().cycles, 0, 'no cycle completed yet');
  assert.equal(w.submits.length, 0, 'nothing submitted automatically');
  assert.ok(w.run().staged?.prompt, 'prompt is staged for operator approval');
});

test('Mock continue mode sends the first prompt once, waits for live enable and the interval, and completes the bounded run', async () => {
  let gate = { reason: 'live-disabled' };
  const w = await started({ agents: [{ id: 'a1', targetId: 'chatgpt' }], sendGate: async () => gate }, { enabled: true, maxCycles: 5 });
  await w.advance(10);
  assert.equal(w.run().waitReason, 'live-disabled');
  assert.equal(w.submits.length, 0);
  await w.ac.pause('a1');
  gate = {};
  await w.ac.onLiveSettingsChanged();
  assert.equal(w.submits.length, 0, 'enabling live sends while paused sends nothing');
  await w.ac.resume('a1');
  await w.set('a1', 'READY');
  assert.equal(w.submits.length, 1, 'Start bootstraps exactly once');
  gate = { reason: 'live-rate-limited', waitMs: 2500 };
  await w.respond('a1');
  assert.equal(w.run().cycles, 1);
  assert.equal(w.submits.length, 1);
  gate = {};
  await w.advance(2500);
  assert.equal(w.submits.length, 2, 'one send after the safe interval');
  for (let cycle = 2; cycle <= 5; cycle++) {
    await w.respond('a1');
    assert.equal(w.submits.length, Math.min(cycle + 1, 5));
  }
  assert.equal(w.run().status, 'completed');
  assert.equal(w.submits.length, 5);
});

test('continue mode ignores generation it did not verify (no observed-cycle sends)', async () => {
  const w = await started();
  await w.respond('a1');
  assert.equal(w.submits.length, 0);
  assert.equal(w.run().phase, 'waiting-cycle');
});

test('browser restart: an active run is never resumed', async () => {
  const w = world({ local: { cfg: { a1: { enabled: true } }, marker: ['a1'] }, session: { runs: {} } });
  const snap = await w.ac.snapshot();
  assert.equal(snap.runs.a1.status, 'stopped');
  assert.equal(snap.runs.a1.stopReason, 'browser-restart');
  await w.respond('a1');
  assert.equal(w.submits.length, 0);
  assert.deepEqual(w.store.marker, []);
});

test('upgrade stops legacy prepared runs and paused runs without erasing configuration', async () => {
  const old = await started({ mode: 'prepare', runtimeVersion: '0.3.8' });
  await flush();
  const saved = structuredClone(old.store.runs);
  assert.equal(saved.a1.phase, 'awaiting-approval');
  for (const status of ['running', 'paused']) {
    const restored = structuredClone(saved);
    restored.a1.status = status;
    delete restored.a1.runtimeVersion; // legacy releases did not record it
    const next = world({ mode: 'prepare', runtimeVersion: '0.4.1',
      local: { cfg: old.store.cfg, marker: ['a1'] }, session: { runs: restored } });
    await next.ac.ready();
    assert.equal(next.run().status, 'stopped');
    assert.equal(next.run().stopReason, 'extension-updated');
    assert.equal(next.run().staged, null);
    assert.deepEqual(next.store.cfg, old.store.cfg);
    assert.deepEqual(next.store.marker, []);
    await next.respond('a1');
    assert.equal(next.submits.length, 0);
    await next.ac.start('a1');
    await flush();
    assert.equal(next.run().runtimeVersion, '0.4.1');
    assert.equal(next.run().phase, 'awaiting-approval');
    assert.equal(next.submits.length, 0);
  }
});

test('local simulation: five total verified cycles including the initial operator instruction', async () => {
  const w = await started({}, { enabled: true, maxCycles: 5 });
  await w.operatorSend('a1', 'كمل تنفيذ');
  for (let i = 0; i < 5; i++) await w.respond('a1');
  assert.equal(w.run().cycles, 5);
  assert.equal(w.run().status, 'completed');
  assert.deepEqual(w.submits.map(x => x.prompt), Array(4).fill('كمل تنفيذ'));
  await w.respond('a1');
  assert.equal(w.submits.length, 4);
});

test('service-worker restart keeps the run (same browser session); an interrupted submission becomes uncertain', async () => {
  const w = await started();
  await w.operatorSend('a1');
  const runs = structuredClone(w.store.runs);
  const w2 = world({ local: { cfg: w.store.cfg, marker: w.store.marker }, session: { runs } });
  await w2.ac.ready();
  assert.equal(w2.run().status, 'running');
  await w2.respond('a1');
  assert.equal(w2.submits.length, 1);

  runs.a1.phase = 'submitting';
  const w3 = world({ local: { cfg: w.store.cfg, marker: ['a1'] }, session: { runs } });
  await w3.ac.ready();
  assert.equal(w3.run().stopReason, 'uncertain-submission');
  await w3.respond('a1');
  assert.equal(w3.submits.length, 0);
});

test('stop while the single continuation is in flight: outcome recorded, nothing more', async () => {
  let release;
  const w = await started({ submitImpl: () => new Promise((r) => { release = r; }) });
  await w.operatorSend('a1');
  await w.respond('a1');
  assert.equal(w.submits.length, 1);
  await w.ac.stop('a1');
  release({ status: 'verified' });
  await flush();
  await w.respond('a1');
  assert.equal(w.submits.length, 1);
  assert.equal(w.run().status, 'stopped');
});

test('v0.2.9 conversation full: copies the last replies into a new chat, follows it and keeps going', async () => {
  const calls = [];
  const moveTo = (n) => (id, prompt, agents, page) => {
    calls.push(prompt);
    Object.assign(agents.get(id), { conversationId: `c-new-${n()}` });
    page.set(id, { status: 'NOT_READY', reason: 'response-in-progress' });
    return { status: 'verified', conversationId: agents.get(id).conversationId, conversationUrl: 'https://chatgpt.com/c/new', tabId: 10 };
  };
  let k = 0;
  const w = await started({ rolloverImpl: moveTo(() => ++k) }, { enabled: true, maxCycles: 5 });
  await w.operatorSend('a1');
  await w.set('a1', 'NOT_READY', 'conversation-limit');
  assert.deepEqual(calls, ['كمل تنفيذ'], 'one rollover with the run prompt');
  assert.equal(w.run().status, 'running');
  assert.equal(w.run().phase, 'in-cycle', 'the first message of the new chat starts a cycle');
  assert.equal(w.run().binding.conversationId, 'c-new-1');
  await w.ac.onAgentChanged('a1'); // the registry moved to the new conversation: not a binding problem
  assert.equal(w.run().status, 'running');
  await w.respond('a1');
  assert.equal(w.submits.length, 1, 'continues in the new chat');
  assert.ok(w.logs.some((l) => l.event === 'autocontinue.rollover'));

  // An automatic send refused because the conversation is full also rolls over.
  const w2 = await started({ rolloverImpl: moveTo(() => 'x'), submitImpl: () => ({ status: 'failed', code: 'conversation-limit' }) }, { enabled: true, maxCycles: 5 });
  await w2.operatorSend('a1');
  await w2.respond('a1');
  assert.equal(w2.submits.length, 1);
  assert.equal(w2.run().status, 'running');
  assert.equal(w2.run().rollovers, 1);
});

test('v0.2.9 rollover: failures stop, uncertain outcomes are never retried, and it is bounded per run', async () => {
  const failed = await started({ rolloverImpl: () => ({ status: 'failed', code: 'new-chat-button-missing' }) });
  await failed.operatorSend('a1');
  await failed.set('a1', 'NOT_READY', 'conversation-limit');
  assert.equal(failed.run().stopReason, 'rollover-failed');

  let n = 0;
  const unsure = await started({ rolloverImpl: () => { n++; return { status: 'unknown', code: 'unknown-outcome' }; } });
  await unsure.operatorSend('a1');
  await unsure.set('a1', 'NOT_READY', 'conversation-limit');
  await unsure.set('a1', 'NOT_READY', 'conversation-limit');
  assert.equal(unsure.run().stopReason, 'uncertain-submission');
  assert.equal(n, 1, 'never retried');

  let m = 0;
  const loop = await started({ rolloverImpl: (id, p, agents) => { m++; agents.get(id).conversationId = `c${m}`; return { status: 'verified', conversationId: `c${m}`, conversationUrl: 'u', tabId: 10 }; } }, { enabled: true, maxCycles: 50 });
  await loop.operatorSend('a1');
  for (let i = 0; i < 6; i++) await loop.set('a1', 'NOT_READY', 'conversation-limit');
  assert.equal(m, AC_LIMITS.rolloversMax);
  assert.equal(loop.run().stopReason, 'conversation-limit');

  // Prepare mode never rolls over (nothing is sent without approval there).
  const prep = await started({ mode: 'prepare', rolloverImpl: () => { throw new Error('must not run'); } });
  await prep.operatorSend('a1');
  await prep.set('a1', 'NOT_READY', 'conversation-limit');
  assert.equal(prep.run().stopReason, 'conversation-limit');
});

test('v0.2.9 rollover text: replies in order, then the prompt, bounded length', () => {
  const t = rolloverText(['أول', 'تاني'], 'كمل تنفيذ');
  assert.ok(t.indexOf('أول') < t.indexOf('تاني') && t.trim().endsWith('كمل تنفيذ'));
  const long = rolloverText(Array.from({ length: 5 }, (_, i) => `${i}`.repeat(20000)), 'كمل تنفيذ');
  assert.ok(long.length <= 8000, String(long.length));
});
