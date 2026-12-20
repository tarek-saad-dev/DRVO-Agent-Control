import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskManager, linkKeys, normalizeLinks, DEFAULT_TASK_ID, TASK_BUSINESSES } from '../../src/lib/agent-tasks.js';
import { createRelay } from '../../src/lib/relay.js';

const conv = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const chatUrl = (n) => 'https://chatgpt.com/c/' + conv(n);

function setup(initial = {}) {
  const shared = {
    state: initial.state || null,
    runs: initial.runs || {},
    legacy: initial.legacy || null,
    legacyLinks: null,
  };
  const peers = new Map(), samples = new Map(), replies = new Map();
  const sent = [], stored = [], logs = [], timers = new Map(), reconnected = [];
  let seq = 0, manager = null;

  function newManager() {
    const store = {
      load: async () => shared.state ? structuredClone(shared.state) : null,
      save: async (s) => { shared.state = structuredClone(s); },
      loadRun: async (id) => shared.runs[id] ? structuredClone(shared.runs[id]) : null,
      saveRun: async (id, run) => { shared.runs[id] = structuredClone(run); },
      removeRun: async (id) => { delete shared.runs[id]; },
      loadLegacy: async () => shared.legacy,
      saveLegacyLinks: async (links) => { shared.legacyLinks = structuredClone(links); },
    };
    manager = createTaskManager({
      store,
      log: async (event, msg) => logs.push([event, msg]),
      relayFactory: ({ load, save, log }) => createRelay({
        load, save, agent: async (id) => peers.get(id) || null,
        check: async () => null, gate: async () => ({}),
        sample: async (id) => samples.get(id) || { status: 'READY' },
        newAttemptId: () => 'attempt-' + (++seq),
        send: async (id, text) => {
          sent.push([id, text]);
          return { status: 'verified', detail: { submittedUserTurnId: 'u' + (++seq), generatingIndicator: true } };
        },
        capture: async (id, after) => ({ afterUserTurnId: after, ...(replies.get(id) || {}) }),
        storeReply: async (id, reply) => stored.push([id, reply]),
        seenReply: async () => false,
        cancelSend: () => {},
        reconnect: async (peer, active) => { if (!active()) return false; reconnected.push(peer.id); return true; },
        opencodeStart: async (peer, prompt, attemptId) => { sent.push([peer.id, prompt]); return { status: 'accepted', jobId: attemptId }; },
        opencodeAwait: async (peer, jobId) => ({
          status: 'completed', reply: replies.get(peer.id)?.text || ('cli done for ' + peer.id),
          turnKey: replies.get(peer.id)?.turnKey || ('cli:' + jobId), sessionId: 'session-' + peer.id,
        }),
        opencodeCancel: async () => {}, opencodeRecover: async () => null,
        settleMs: 1,
        schedule: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
        unschedule: (id) => timers.delete(id),
      }),
    });
    return manager;
  }

  const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
  const fire = async () => {
    for (const [id, fn] of [...timers]) { timers.delete(id); fn(); }
    await manager.kickAll();
    await flush();
  };
  const peer = (key, n, over = {}) => {
    const p = { id: key, conversationId: 'conv-' + key, targetId: 'chatgpt', url: chatUrl(n), connection: 'connected', ...over };
    peers.set(key, p);
    return p;
  };
  newManager();
  return {
    shared, peers, samples, replies, sent, stored, logs, timers, reconnected, flush, fire, peer,
    get manager() { return manager; },
    reload() { timers.clear(); return newManager(); },
    link(supervisor, workers) { return { supervisorUrl: supervisor.url, workers: workers.map((w) => w.type === 'opencode' ? { type: 'opencode', projectDir: w.projectDir } : { type: w.targetId === 'freebuff' ? 'freebuff' : 'chatgpt', url: w.url }) }; },
  };
}

const dispatch = (tasks) => JSON.stringify({ action: 'dispatch', tasks });

test('three independent Agent Loops run at the same time across businesses and repositories', async () => {
  const w = setup();
  const s1 = w.peer('s1', 1), a1 = w.peer('a1', 2), b1 = w.peer('b1', 3);
  const s2 = w.peer('s2', 4), c1 = w.peer('c1', 5);
  const s3 = w.peer('s3', 6);
  const oc = w.peer('oc1', 0, { targetId: 'opencode', type: 'opencode', conversationId: 'opencode:oc1', url: 'opencode://worker/oc1', projectDir: 'C:/repos/one' });

  const t1 = await w.manager.create({ name: 'Website rebuild', business: 'DRVO Tech', priority: 'high', links: w.link(s1, [a1, b1]) });
  const t2 = await w.manager.create({ name: 'Salon campaign', business: 'Cut Salon', priority: 'normal', links: w.link(s2, [c1]) });
  const t3 = await w.manager.create({ name: 'Repo maintenance', business: 'Personal', priority: 'low', links: w.link(s3, [oc]) });
  assert.deepEqual(TASK_BUSINESSES.slice(0, 2), ['DRVO Tech', 'Cut Salon']);

  await w.manager.start(t1.id, { supervisor: s1, workers: [a1, b1], links: w.link(s1, [a1, b1]) });
  await w.manager.start(t2.id, { supervisor: s2, workers: [c1], links: w.link(s2, [c1]) });
  await w.manager.start(t3.id, { supervisor: s3, workers: [oc], links: w.link(s3, [oc]) });
  await w.flush();
  assert.equal(w.sent.filter(([id]) => id === 's1').length, 1);
  assert.equal(w.sent.filter(([id]) => id === 's2').length, 1);
  assert.equal(w.sent.filter(([id]) => id === 's3').length, 1);
  assert.equal(new Set(w.sent.map(([id]) => id)).size, 3, 'each supervisor got only its own kickoff');

  w.replies.set('s1', { text: dispatch([{ workerId: 'a1', text: 'TASK ONE ALPHA' }, { workerId: 'b1', text: 'TASK ONE BETA' }]), turnKey: 's1-r1' });
  w.replies.set('s2', { text: dispatch([{ workerId: 'c1', text: 'TASK TWO GAMMA' }]), turnKey: 's2-r1' });
  w.replies.set('s3', { text: dispatch([{ workerId: 'oc1', text: 'TASK THREE DELTA' }]), turnKey: 's3-r1' });
  await w.fire();
  assert.ok(w.sent.some(([id, text]) => id === 'a1' && text === 'TASK ONE ALPHA'));
  assert.ok(w.sent.some(([id, text]) => id === 'b1' && text === 'TASK ONE BETA'));
  assert.ok(w.sent.some(([id, text]) => id === 'c1' && text === 'TASK TWO GAMMA'));
  assert.ok(w.sent.some(([id, text]) => id === 'oc1' && text === 'TASK THREE DELTA'));
  assert.ok(!w.sent.some(([id, text]) => ['a1', 'b1', 'c1', 'oc1'].includes(id) && /TASK (TWO|THREE|ONE)/.test(text) && !((id === 'a1' || id === 'b1') && text.startsWith('TASK ONE')) && !(id === 'c1' && text.startsWith('TASK TWO')) && !(id === 'oc1' && text.startsWith('TASK THREE'))), 'no cross-task instructions');

  w.replies.set('a1', { text: 'alpha done', turnKey: 'a1-r' });
  w.replies.set('b1', { text: 'beta done', turnKey: 'b1-r' });
  w.replies.set('c1', { text: 'gamma done', turnKey: 'c1-r' });
  w.replies.set('s1', { text: 'DRVO_WAIT', turnKey: 's1-r2' });
  w.replies.set('s2', { text: 'DRVO_WAIT', turnKey: 's2-r2' });
  await w.fire();
  assert.ok(w.stored.some(([id, r]) => id === 'a1' && r.text === 'alpha done'));
  assert.ok(w.stored.some(([id, r]) => id === 'b1' && r.text === 'beta done'));
  assert.ok(w.stored.some(([id, r]) => id === 'c1' && r.text === 'gamma done'));
  assert.ok(w.stored.some(([id, r]) => /cli done/.test(r.text)));
  // The supervisor receives reports in FIFO order; capture its first wait reply to drain the second report.
  await w.fire();
  const reports1 = w.sent.filter(([id, text]) => id === 's1' && /^Worker /.test(text));
  assert.ok(reports1.some(([, text]) => text.includes('alpha done')) && reports1.some(([, text]) => text.includes('beta done')));
  assert.ok(!w.sent.some(([id, text]) => id === 's1' && (text.includes('gamma done') || /cli done/.test(text))), 'task one supervisor gets no other task reports');
  assert.ok(!w.sent.some(([id, text]) => id === 's2' && (text.includes('alpha done') || text.includes('beta done'))), 'task two supervisor gets no task one reports');

  const list = w.manager.list();
  assert.equal(list.length, 3);
  assert.deepEqual(new Set(list.map((t) => t.business)), new Set(['DRVO Tech', 'Cut Salon', 'Personal']));
  assert.ok(list.every((t) => t.status === 'running'));
  assert.equal(list.find((t) => t.id === t1.id).workers, 2);
  assert.equal(list.find((t) => t.id === t3.id).workers, 1);
  assert.equal(w.shared.runs[t1.id].sends >= 1, true);
  assert.equal(w.shared.runs[t2.id].sends >= 1, true);
});

test('independent pause, resume, stop and adding a worker during execution', async () => {
  const w = setup();
  const s1 = w.peer('s1', 11), a1 = w.peer('a1', 12);
  const s2 = w.peer('s2', 13), b1 = w.peer('b1', 14), b2 = w.peer('b2', 15);
  const t1 = await w.manager.create({ name: 'Task one', links: w.link(s1, [a1]) });
  const t2 = await w.manager.create({ name: 'Task two', links: w.link(s2, [b1]) });
  await w.manager.start(t1.id, { supervisor: s1, workers: [a1], links: w.link(s1, [a1]) });
  await w.manager.start(t2.id, { supervisor: s2, workers: [b1], links: w.link(s2, [b1]) });
  w.replies.set('s1', { text: 'DRVO_WAIT', turnKey: 's1-1' });
  w.replies.set('s2', { text: 'DRVO_WAIT', turnKey: 's2-1' });
  await w.fire();

  const sentBefore = w.sent.length;
  await w.manager.pause(t1.id);
  assert.equal(w.manager.list().find((t) => t.id === t1.id).status, 'paused');
  assert.equal(w.manager.snapshotFor(t1.id).paused, true);
  await w.manager.supervisorMessage(t1.id, 'Owner: queued while paused');
  await w.manager.kickAll(); await w.flush(); await w.fire();
  assert.equal(w.sent.length, sentBefore, 'paused task sends nothing');
  assert.equal(w.sent.some(([id, text]) => id === 's1' && text.includes('queued while paused')), false);
  assert.equal(w.manager.list().find((t) => t.id === t2.id).status, 'running', 'other task keeps running');

  await w.manager.resume(t1.id);
  await w.flush();
  assert.equal(w.manager.list().find((t) => t.id === t1.id).status, 'running');
  assert.ok(w.sent.some(([id, text]) => id === 's1' && text.includes('queued while paused')), 'resumed task continues its queue once');
  assert.equal(w.sent.filter(([id, text]) => id === 's1' && text.includes('queued while paused')).length, 1);

  // Add a second worker to task two while it is running.
  await w.manager.addWorkers(t2.id, [b2], w.link(s2, [b1, b2]));
  assert.equal(w.manager.snapshotFor(t2.id).workers.length, 2);
  assert.ok((w.shared.runs[t2.id].supervisor.queue || []).some((m) => String(m.text).startsWith('DRVO_WORKERS_ADDED') && m.text.includes('b2')));

  // Stop task one; task two is not stopped.
  await w.manager.stop(t1.id);
  assert.equal(w.manager.list().find((t) => t.id === t1.id).status, 'stopped');
  assert.equal(w.manager.list().find((t) => t.id === t2.id).status, 'running');
  const afterStop = w.sent.length;
  await w.manager.supervisorMessage(t1.id, 'should not send').catch(() => {});
  await w.fire();
  assert.equal(w.sent.slice(afterStop).some(([id]) => id === 's1'), false, 'stopped task never sends again');
  await w.manager.stop(t2.id);
});

test('notes and task metadata persist, duplicate copies configuration, archive hides and clears the run', async () => {
  const w = setup();
  const s = w.peer('s', 21), a = w.peer('a', 22);
  const t = await w.manager.create({ name: 'Draft task', business: 'Hawai', priority: 'low', links: w.link(s, [a]) });
  await w.manager.update(t.id, { name: 'Renamed task', business: 'Creative Marketing', priority: 'high', notes: 'Saved notes line 1\nline 2' });
  await w.reload(); await w.manager.ready();
  const loaded = w.manager.get(t.id);
  assert.equal(loaded.name, 'Renamed task');
  assert.equal(loaded.business, 'Creative Marketing');
  assert.equal(loaded.priority, 'high');
  assert.equal(loaded.notes, 'Saved notes line 1\nline 2');
  assert.equal(loaded.links.supervisorUrl, s.url);
  assert.equal(loaded.links.workers[0].url, a.url);

  const dup = await w.manager.duplicate(t.id);
  assert.notEqual(dup.id, t.id);
  assert.equal(dup.name, 'Renamed task (copy)');
  assert.equal(dup.business, 'Creative Marketing');
  assert.equal(dup.notes, loaded.notes);
  assert.equal(dup.status, 'idle');

  await w.manager.start(t.id, { supervisor: s, workers: [a], links: w.link(s, [a]) });
  await w.flush();
  await w.manager.archive(t.id);
  assert.equal(w.manager.list().some((x) => x.id === t.id), false, 'archived task hidden by default');
  assert.equal(w.manager.list({ includeArchived: true }).find((x) => x.id === t.id).archived, true);
  assert.equal(w.shared.runs[t.id], undefined, 'archived task run removed');
  assert.ok(w.manager.get(dup.id), 'duplicate remains available');
});

test('conflicting conversations or local project directories cannot run in two active tasks', async () => {
  const w = setup();
  const s1 = w.peer('s1', 31), a1 = w.peer('a1', 32);
  const s2 = w.peer('s2', 33);
  const t1 = await w.manager.create({ name: 'Active one', links: w.link(s1, [a1]) });
  const t2 = await w.manager.create({ name: 'Second', links: w.link(s2, []) });
  await w.manager.start(t1.id, { supervisor: s1, workers: [a1], links: w.link(s1, [a1]) });
  await assert.rejects(() => w.manager.assertAvailable(t2.id, { supervisorUrl: s2.url, workers: [{ type: 'chatgpt', url: a1.url }] }), /already used by active task/);
  await assert.rejects(() => w.manager.assertAvailable(t2.id, { supervisorUrl: s1.url, workers: [{ type: 'chatgpt', url: s2.url }] }), /already used by active task/);

  const oc1 = { type: 'opencode', projectDir: 'C:/repos/shared' };
  const oc2 = { type: 'opencode', projectDir: 'C:\\repos\\shared\\' };
  assert.deepEqual([...linkKeys({ supervisorUrl: '', workers: [oc1] })], [...linkKeys({ supervisorUrl: '', workers: [oc2] })], 'same project directory normalizes');
  const c1 = await w.manager.create({ name: 'CLI one', links: { supervisorUrl: s2.url, workers: [oc1] } });
  await w.manager.start(c1.id, { supervisor: s2, workers: [w.peer('oc1', 0, { targetId: 'opencode', type: 'opencode', conversationId: 'opencode:oc1', url: 'opencode://worker/oc1', projectDir: 'C:/repos/shared' })], links: { supervisorUrl: s2.url, workers: [oc1] } });
  const t3 = await w.manager.create({ name: 'CLI two', links: { supervisorUrl: w.peer('s3', 34).url, workers: [oc2] } });
  await assert.rejects(() => w.manager.assertAvailable(t3.id, { supervisorUrl: w.peer('s4', 35).url, workers: [oc2] }), /local project directory is already used/);
  await assert.rejects(() => w.manager.start(t2.id, { supervisor: s2, workers: [a1], links: w.link(s2, [a1]) }), /already used by active task/);
  await w.manager.stop(t1.id);
  await w.manager.stop(c1.id);
  await w.manager.assertAvailable(t2.id, { supervisorUrl: s2.url, workers: [{ type: 'chatgpt', url: a1.url }] });
});

test('failure in one task never stops the other running tasks', async () => {
  const w = setup();
  const s1 = w.peer('s1', 41), a1 = w.peer('a1', 42);
  const s2 = w.peer('s2', 43), b1 = w.peer('b1', 44);
  const t1 = await w.manager.create({ name: 'Will fail', links: w.link(s1, [a1]) });
  const t2 = await w.manager.create({ name: 'Keeps going', links: w.link(s2, [b1]) });
  await w.manager.start(t1.id, { supervisor: s1, workers: [a1], links: w.link(s1, [a1]) });
  await w.manager.start(t2.id, { supervisor: s2, workers: [b1], links: w.link(s2, [b1]) });
  // Task one supervisor reports signed-out; task two remains healthy.
  w.samples.set('s1', { status: 'NOT_READY', reason: 'signed-out' });
  await w.fire();
  assert.equal(w.manager.snapshotFor(t1.id).status, 'stopped');
  assert.equal(w.manager.list().find((t) => t.id === t1.id).status, 'needs-attention');
  assert.equal(w.manager.snapshotFor(t2.id).status, 'running');
  assert.equal(w.manager.list().find((t) => t.id === t2.id).status, 'running');
  w.replies.set('s2', { text: 'DRVO_WAIT', turnKey: 's2-ok' });
  await w.fire();
  assert.equal(w.manager.snapshotFor(t2.id).status, 'running');
  assert.ok(w.stored.some(([id]) => id === 's2'), 'other task still captures and stores its reply');
  await w.manager.stop(t2.id);
});

test('tasks, notes, pending responses and paused state survive a backend/service-worker restart', async () => {
  const w = setup();
  const s = w.peer('s', 51), a = w.peer('a', 52);
  const t = await w.manager.create({ name: 'Persistent task', business: 'DRVO Tech', links: w.link(s, [a]) });
  await w.manager.update(t.id, { notes: 'keep these notes' });
  await w.manager.start(t.id, { supervisor: s, workers: [a], links: w.link(s, [a]) });
  await w.flush();
  w.replies.set('s', { text: dispatch([{ workerId: 'a', text: 'do work after restart' }]), turnKey: 's-r1' });
  await w.fire();
  assert.equal(w.sent.filter(([id, text]) => id === 'a' && text === 'do work after restart').length, 1);
  const sentBefore = w.sent.length;
  const runBefore = structuredClone(w.shared.runs[t.id]);
  assert.equal(runBefore.workers[0].phase, 'waiting-response');

  // Restart: new manager over the same durable storage. No duplicate instruction is sent.
  await w.reload(); await w.manager.ready(); await w.manager.kickAll(); await w.flush();
  assert.equal(w.manager.get(t.id).notes, 'keep these notes');
  assert.equal(w.manager.snapshotFor(t.id).status, 'running');
  assert.equal(w.sent.length, sentBefore, 'restart never resends a verified instruction');
  assert.equal(w.sent.filter(([id, text]) => id === 'a' && text === 'do work after restart').length, 1);

  // The pending response completed while the worker was down.
  w.replies.set('a', { text: 'work finished while offline', turnKey: 'a-r1' });
  w.replies.set('s', { text: 'DRVO_WAIT', turnKey: 's-r2' });
  await w.fire();
  assert.ok(w.stored.some(([id, r]) => id === 'a' && r.text === 'work finished while offline'));
  assert.ok(w.sent.some(([id, text]) => id === 's' && text.includes('work finished while offline')));
  await w.manager.stop(t.id);

  // Paused state survives restart and does not send until resumed.
  const t2 = await w.manager.create({ name: 'Paused task', links: w.link(w.peer('ps', 53), [w.peer('pa', 54)]) });
  const ps = w.peers.get('ps'), pa = w.peers.get('pa');
  await w.manager.start(t2.id, { supervisor: ps, workers: [pa], links: w.link(ps, [pa]) });
  await w.flush();
  w.replies.set('ps', { text: 'DRVO_WAIT', turnKey: 'ps-1' });
  await w.fire();
  await w.manager.pause(t2.id);
  await w.manager.supervisorMessage(t2.id, 'after restart message');
  const before = w.sent.length;
  await w.reload(); await w.manager.ready(); await w.manager.kickAll(); await w.flush(); await w.fire();
  assert.equal(w.manager.list().find((x) => x.id === t2.id).status, 'paused');
  assert.equal(w.sent.length, before, 'paused task stays quiet after restart');
  await w.manager.resume(t2.id); await w.flush();
  assert.ok(w.sent.some(([id, text]) => id === 'ps' && text === 'after restart message'));
  await w.manager.stop(t2.id);
});

test('existing single-loop configuration and run migrate into the task list without data loss', async () => {
  const supUrl = chatUrl(61), workerUrl = chatUrl(62);
  const legacyRun = {
    status: 'completed', supervisor: { id: 's-legacy', conversationId: 'conv-s', targetId: 'chatgpt', url: supUrl, phase: 'idle', queue: [], reason: null },
    workers: [{ id: 'w-legacy', conversationId: 'conv-w', targetId: 'chatgpt', url: workerUrl, phase: 'idle', queue: [], reason: null }],
    sends: 4, rounds: 2, reason: 'Supervisor declared completion', workerRequests: [], protocolMode: false,
  };
  const w = setup({ legacy: { links: { supervisorUrl: supUrl, workers: [{ type: 'chatgpt', url: workerUrl }], workerUrls: [workerUrl] }, run: legacyRun } });
  await w.manager.ready();
  const list = w.manager.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, DEFAULT_TASK_ID);
  assert.equal(list[0].name, 'Agent Loop');
  assert.equal(list[0].status, 'completed');
  assert.equal(list[0].supervisorUrl, supUrl);
  const task = w.manager.get(DEFAULT_TASK_ID);
  assert.equal(task.links.workers[0].url, workerUrl);
  assert.equal(task.snapshot.sends, 4);
  assert.equal(task.snapshot.rounds, 2);
  assert.ok(task.log.some((entry) => entry.event === 'task.migrated' || entry.event === 'relay.migrated'));

  // A legacy relayStart still works on the default task with the migrated links.
  await w.reload(); await w.manager.ready();
  assert.equal(w.manager.list().length, 1, 'migration runs once and keeps one default task');
});

test('temporary DOM/URL failures recover automatically without resending delivered messages', async () => {
  const supervisor = { id: 's', conversationId: 'supervisor', targetId: 'mock' };
  const worker = { id: 'w', conversationId: 'worker', targetId: 'mock' };
  const sent = [], stored = [], timers = new Map(), reconnected = [];
  let state = null, seq = 0, samples = { s: { status: 'NOT_READY', reason: 'composer-not-found' }, w: { status: 'READY' } };
  let agentState = { s: { ...supervisor, connection: 'connected' }, w: { ...worker, connection: 'connected' } };
  const replies = {};
  const relay = createRelay({
    load: async () => state, save: async (r) => { state = structuredClone(r); },
    agent: async (id) => agentState[id],
    check: async () => null, gate: async () => ({}),
    sample: async (id) => samples[id] || { status: 'READY' },
    send: async (id, text) => { sent.push([id, text]); return { status: 'verified', detail: { submittedUserTurnId: 'u' + (++sent.length), generatingIndicator: true } }; },
    capture: async (id, after) => replies[id] ? { afterUserTurnId: after, ...replies[id] } : { code: 'no-replies-found' },
    storeReply: async (id, r) => stored.push([id, r]), seenReply: async () => false, cancelSend: () => {},
    reconnect: async (peer, active) => { if (!active()) return false; reconnected.push(peer.id); agentState[peer.id] = { ...agentState[peer.id], connection: 'connected' }; return true; },
    settleMs: 1,
    schedule: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
    unschedule: (id) => timers.delete(id),
  });
  const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
  const fire = async () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } await relay.kick(); await flush(); };

  await relay.start(supervisor, worker); await relay.kick(); await flush();
  assert.equal(sent.length, 0, 'temporary composer failure blocks the send, not the task');
  assert.equal(state.status, 'running');
  assert.equal(state.reason, 'composer-not-found');
  assert.ok(timers.size >= 1, 'a bounded retry is scheduled');

  // The page recovers: the queued message is sent once, never duplicated.
  samples.s = { status: 'READY' };
  await relay.onSample('s', { status: 'READY' }); await relay.kick(); await flush();
  assert.equal(sent.filter(([id]) => id === 's').length, 1);
  assert.equal(state.supervisor.phase, 'waiting-response');

  // Holding reply after the send is verified: recovery retries capture, no resend.
  replies.s = { text: 'DRVO_WAIT', turnKey: 's1' };
  samples.s = { status: 'READY' };
  await fire();
  assert.equal(sent.filter(([id]) => id === 's').length, 1);
  assert.equal(stored.length, 1);

  // URL change in the browser: reconnect, keep the lane, do not fail or resend.
  agentState.s = { ...agentState.s, connection: 'url-changed' };
  await relay.onAgentChanged('s'); await relay.kick(); await flush();
  assert.ok(reconnected.includes('s'));
  assert.equal(state.status, 'running');
  assert.equal(sent.filter(([id]) => id === 's').length, 1, 'URL change never resends a delivered message');
  await relay.stop();
});

test('bounded recovery stops retrying and marks the lane for review after the limit', async () => {
  const supervisor = { id: 's', conversationId: 'supervisor', targetId: 'mock' };
  const worker = { id: 'w', conversationId: 'worker', targetId: 'mock' };
  const timers = new Map();
  let state = null, seq = 0;
  const relay = createRelay({
    load: async () => state, save: async (r) => { state = structuredClone(r); },
    agent: async (id) => id === 's' ? supervisor : worker,
    check: async () => null, gate: async () => ({}),
    sample: async () => ({ status: 'NOT_READY', reason: 'idle-control-missing' }),
    send: async () => { assert.fail('must not send while the page control is missing'); },
    capture: async () => null, storeReply: async () => {}, seenReply: async () => false, cancelSend: () => {},
    settleMs: 1,
    schedule: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
    unschedule: (id) => timers.delete(id),
  });
  await relay.start(supervisor, worker); await relay.kick();
  for (let i = 0; i < 40 && state.status === 'running'; i++) {
    const due = [...timers.entries()];
    timers.clear();
    for (const [, fn] of due) fn();
    await new Promise((r) => setImmediate(r));
    await relay.kick();
  }
  assert.equal(state.status, 'stopped');
  assert.equal(state.reason, 'idle-control-missing');
});

test('normalizeLinks keeps custom businesses and supported worker shapes', () => {
  const links = normalizeLinks({ supervisorUrl: ' u ', workers: [{ type: 'freebuff', url: 'https://freebuff.com/?thread=x' }, { type: 'kilo', projectDir: 'C:/p', model: 'kilo/x' }, { type: 'chatgpt', url: 'https://chatgpt.com/c/' + conv(1) }] });
  assert.equal(links.supervisorUrl, 'u');
  assert.equal(links.supervisor.type, 'chatgpt');
  assert.equal(links.workers.length, 3);
  assert.equal(links.workers[1].type, 'kilo');
  assert.equal(links.workers[1].projectDir, 'C:/p');
});

test('Gemini supervisor and worker links are kept as gemini', () => {
  const gs = 'https://gemini.google.com/app/a1b2c3d4e5f60718';
  const gw = 'https://gemini.google.com/app/b1b2c3d4e5f60728';
  const fromUrls = normalizeLinks({ supervisorUrl: gs, workers: [{ type: 'gemini', url: gw }] });
  assert.equal(fromUrls.supervisor.type, 'gemini');
  assert.equal(fromUrls.supervisor.url, gs);
  assert.equal(fromUrls.workers[0].type, 'gemini');
  const legacy = normalizeLinks({ workerUrls: [gw] });
  assert.equal(legacy.workers[0].type, 'gemini');
  const keys = [...linkKeys(fromUrls)];
  assert.ok(keys.includes('conversation:' + gs));
  assert.ok(keys.includes('conversation:' + gw));
});

test('CLI providers can be Supervisor or Worker and reserve their project directory', async () => {
  const links = normalizeLinks({ supervisorUrl: 'stale', supervisor: { type: 'claude', projectDir: 'C:/repos/app', model: 'opus' }, workers: [{ type: 'opencode', projectDir: 'C:/repos/other' }] });
  assert.equal(links.supervisorUrl, '');
  assert.equal(links.supervisor.type, 'claude');
  assert.equal(links.supervisor.projectDir, 'C:/repos/app');
  assert.equal(links.supervisor.model, 'opus');
  const keys = [...linkKeys(links)];
  assert.ok(keys.includes('project:c:/repos/app'), 'CLI supervisor project dir is a link key');
  assert.ok(keys.includes('project:c:/repos/other'), 'CLI worker project dir is a link key');
  const w = setup();
  const worker = w.peer('cw', 51);
  const task = await w.manager.create({ name: 'Claude supervisor', links });
  assert.equal(task.links.supervisor.type, 'claude');
  assert.equal(task.supervisorUrl, '');
  const sup = w.peer('cs', 52, { targetId: 'claude', type: 'claude', conversationId: 'claude:cs', url: 'claude://worker/cs', projectDir: 'C:/repos/app', model: 'opus' });
  const cliWorker = w.peer('cw', 53, { targetId: 'opencode', type: 'opencode', conversationId: 'opencode:cw', url: 'opencode://worker/cw', projectDir: 'C:/repos/other' });
  await w.manager.start(task.id, { supervisor: sup, workers: [cliWorker], links });
  assert.equal(w.manager.isSupervisor('cs'), true);
  assert.equal(w.manager.isSupervisor('cw'), false);
  const other = await w.manager.create({ name: 'Other', links: { supervisorUrl: worker.url, workers: [] } });
  await assert.rejects(() => w.manager.assertAvailable(other.id, { supervisor: { type: 'claude', projectDir: 'C:/repos/app', model: 'opus' }, workers: [] }), /local project directory is already used/);
  await w.manager.stop(task.id);
});
