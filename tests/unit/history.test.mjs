// History retention: bounded diagnostics, protected audit records, dedup, pagination, export, cleanup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { History, MemoryHistoryBackend, classifyRecord } from '../../src/lib/history.js';

const DAY = 86_400_000;

test('per-scope history with pagination and search', async () => {
  const h = new History({ backend: new MemoryHistoryBackend() });
  for (let i = 0; i < 30; i++) await h.append({ type: 'task.completed', msg: `unit ${i}`, scope: { projectId: i % 2 ? 'p1' : 'p2', taskId: `t${i % 3}`, agentId: 'a' } });
  await h.append({ type: 'supervisor.approved', cls: 'audit', msg: 'approved checkout', scope: { projectId: 'p1', taskId: 't9' } });
  const p1 = await h.query({ projectId: 'p1', limit: 10 });
  assert.equal(p1.items.length, 10);
  assert.ok(p1.items.every((r) => r.scope.projectId === 'p1'));
  assert.equal(p1.items[0].type, 'supervisor.approved', 'newest first');
  const page2 = await h.query({ projectId: 'p1', limit: 10, before: p1.nextCursor });
  assert.equal(page2.items.length, 6);
  assert.equal(page2.nextCursor, null);
  assert.ok(page2.items.every((r) => r.id < p1.items.at(-1).id), 'pages do not overlap');
  assert.equal((await h.query({ taskId: 't1' })).items.length, 10);
  assert.equal((await h.query({ text: 'CHECKOUT' })).items.length, 1, 'case-insensitive search');
  assert.equal((await h.query({ cls: 'audit' })).items.length, 1);
});

test('deduplication folds repeated diagnostic events', async () => {
  let t = 1000;
  const h = new History({ backend: new MemoryHistoryBackend(), now: () => t });
  for (let i = 0; i < 25; i++) { await h.append({ type: 'connection.lost', msg: 'Tab 7 closed', scope: { agentId: 'a' } }); t += 1000; }
  const r = await h.query({});
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].count, 25);
  t += 120_000; // outside the window → a new record
  await h.append({ type: 'connection.lost', msg: 'Tab 7 closed', scope: { agentId: 'a' } });
  assert.equal((await h.query({})).items.length, 2);
  assert.equal((await h.stats()).removed.dedup, 24);
});

test('bounded diagnostics (count + age); audit records of active tasks are never removed', async () => {
  let t = 0;
  const active = new Set(['live-task']);
  const h = new History({ backend: new MemoryHistoryBackend(), now: () => t, retention: { diagMaxEntries: 100, diagMaxAgeDays: 14, auditSoftLimit: 10, auditRetentionDays: 30, cleanupEvery: 10 }, isActive: (s) => active.has(s.taskId) });
  for (let i = 0; i < 20; i++) await h.append({ type: 'supervisor.approved', cls: 'audit', msg: `a${i}`, scope: { taskId: i < 10 ? 'live-task' : 'old-task' } });
  for (let i = 0; i < 300; i++) await h.append({ type: 'diag', msg: `d${i}` });
  let st = await h.stats();
  assert.ok(st.diag <= 110, `diag bounded (${st.diag})`);
  assert.equal(st.audit, 20, 'audit untouched while young');
  t += 400 * DAY; // everything is old now
  await h.cleanup();
  st = await h.stats();
  assert.equal(st.diag, 0, 'expired diagnostics removed');
  assert.equal(st.audit, 20, 'audit not removed before it was exported');
  const doc = await h.exportAudit();
  assert.equal(doc.format, 'drvo-audit/1');
  assert.equal(doc.records.length, 20);
  await h.cleanup();
  st = await h.stats();
  assert.equal(st.audit, 10, 'only exported, expired audit of CLOSED tasks removed');
  const left = await h.query({ cls: 'audit', limit: 50 });
  assert.ok(left.items.every((r) => r.scope.taskId === 'live-task'), 'active task evidence kept');
});

test('retention settings are validated with safe floors', () => {
  const h = new History({ backend: new MemoryHistoryBackend() });
  const r = h.setRetention({ diagMaxEntries: 5, auditRetentionDays: 1, bogus: 3, diagMaxAgeDays: 'x' });
  assert.equal(r.diagMaxEntries, 100);
  assert.equal(r.auditRetentionDays, 30);
  assert.equal(r.diagMaxAgeDays, 14);
  assert.ok(!('bogus' in r));
});

test('large payloads are clipped', async () => {
  const h = new History({ backend: new MemoryHistoryBackend() });
  const rec = await h.append({ type: 'x', msg: 'm'.repeat(2000), data: { big: 'z'.repeat(10_000) } });
  assert.equal(rec.msg.length, 500);
  assert.equal(rec.data.truncated, true);
});

test('review #4: essential orchestration and operator events are classified as audit records', () => {
  for (const t of ['orch.task.operator-result', 'orch.approved', 'orch.task.accepted', 'orch.task.blocker-added', 'orch.task.cancel-requested', 'agent.assigned', 'project.created', 'task.created', 'task.send.verified', 'task.sent-manually', 'orch.supervisor.rework', 'orch.criteria.verified', 'orch.contract.agreed', 'orch.comm.request', 'submission.verified', 'submission.unknown'])
    assert.equal(classifyRecord(t), 'audit', t);
  for (const t of ['tab.validated', 'connection.lost', 'orch.task.queued', 'orch.run.started']) assert.equal(classifyRecord(t), 'diag', t);
  assert.equal(classifyRecord('orch.task.completed', true), 'audit', 'producer audit flag wins');
});

test('review #13: the export marker is a record id, so records appended in the same millisecond are not treated as exported', async () => {
  const t = 5;
  const h = new History({ backend: new MemoryHistoryBackend(), now: () => t, retention: { auditSoftLimit: 1, auditRetentionDays: 30 }, isActive: () => false });
  await h.append({ type: 'orch.approved', cls: 'audit', msg: 'a' });
  await h.exportAudit();
  await h.append({ type: 'orch.approved', cls: 'audit', msg: 'b (same ms, not exported)' });
  h.now = () => t + 400 * DAY;
  await h.cleanup();
  const left = await h.query({ cls: 'audit' });
  assert.deepEqual(left.items.map((r) => r.msg), ['b (same ms, not exported)']);
});
