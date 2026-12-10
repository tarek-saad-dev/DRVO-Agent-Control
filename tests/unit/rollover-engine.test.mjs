// v0.2.9: engine.rollover — conversation full → last replies into a new chat, exactly one send, agent follows.
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = { local: {}, session: {} };
const area = (k) => ({
  async get(key) { if (typeof key === 'string') return key in mem[k] ? { [key]: structuredClone(mem[k][key]) } : {}; return structuredClone(mem[k]); },
  async set(obj) { Object.assign(mem[k], structuredClone(obj)); },
});
globalThis.chrome = { storage: { local: area('local'), session: area('session'), onChanged: { addListener() {} } } };

const engine = await import('../../src/lib/engine.js');
const { addAgent, getAgent, updateAgent } = await import('../../src/lib/registry.js');
const { patchSettings } = await import('../../src/lib/store.js');

const OLD = 'https://chatgpt.com/g/g-p-x-hawai/c/6b172aec-d46c-83ea-832e-c1639c0bb538';
const NEW_PATH = '/g/g-p-x-hawai/c/6b200000-0000-83ea-0000-000000000001';

function fakeTab({ collect, send }) {
  const calls = [];
  let url = OLD;
  return {
    calls,
    adapter: {
      getTab: async (id) => (id === 7 ? { id: 7, url, status: 'complete' } : null),
      findTabsByCanonicalUrl: async () => [],
      hasPermission: async () => true,
      runInTab: async (tabId, fn, [mode, cfg]) => {
        calls.push({ mode, cfg });
        if (mode === 'rollover-collect') { const r = collect(cfg); if (r.clicked) url = 'https://chatgpt.com/g/g-p-x-hawai/project'; return r; }
        if (mode === 'rollover-send') { const r = send(cfg); if (r.evidence?.newPath) url = 'https://chatgpt.com' + r.evidence.newPath; return r; }
        throw new Error('unexpected mode ' + mode);
      },
    },
  };
}

async function freshAgent() {
  mem.local = {}; mem.session = {};
  const a = await addAgent({ name: 'referal code', project: 'p', environment: 'Production', url: OLD, tabId: 7 });
  await updateAgent(a.id, { connection: 'connected' });
  return a.id;
}
const build = (replies) => `HANDOVER:${replies.join('|')}`;

test('rollover: copies replies, sends once in the new chat, binds the same agent to it', async () => {
  const id = await freshAgent();
  await patchSettings({ liveEnabled: true });
  const t = fakeTab({
    collect: () => ({ status: 'ok', clicked: true, replies: ['r1', 'r2'] }),
    send: () => ({ status: 'verified', clicked: true, evidence: { newPath: NEW_PATH } }),
  });
  const r = await engine.rollover(id, { buildText: build, maxReplies: 5 }, t.adapter);
  assert.equal(r.status, 'verified', JSON.stringify(r));
  assert.deepEqual(t.calls.map((c) => c.mode), ['rollover-collect', 'rollover-send']);
  assert.equal(t.calls[1].cfg.command, 'HANDOVER:r1|r2');
  assert.equal(t.calls[1].cfg.oldPath, new URL(OLD).pathname);
  const a = await getAgent(id);
  assert.equal(a.conversationUrl, 'https://chatgpt.com' + NEW_PATH);
  assert.equal(a.tabId, 7);
  assert.equal(a.previousConversations.at(-1).conversationUrl, OLD);
  assert.equal(a.previousConversations.at(-1).reason, 'conversation-limit');
  assert.ok(a.lastLiveSubmitAt > 0);
  assert.ok(mem.local.log.some((e) => e.event === 'rollover.completed' && e.msg.includes(NEW_PATH)));
  assert.deepEqual(mem.local.inflight?.[id] ?? null, null, 'in-flight marker cleared');
});

test('rollover: live sends off → nothing is touched', async () => {
  const id = await freshAgent();
  await patchSettings({ liveEnabled: false });
  const t = fakeTab({ collect: () => assert.fail('no script'), send: () => assert.fail('no send') });
  const r = await engine.rollover(id, { buildText: build }, t.adapter);
  assert.deepEqual([r.status, r.code, t.calls.length], ['failed', 'live-disabled', 0]);
});

test('rollover: no "Start new chat" button → failed, nothing sent, agent unchanged', async () => {
  const id = await freshAgent();
  await patchSettings({ liveEnabled: true });
  const t = fakeTab({ collect: () => ({ status: 'failed', code: 'new-chat-button-missing', clicked: false }), send: () => assert.fail('no send') });
  const r = await engine.rollover(id, { buildText: build }, t.adapter);
  assert.deepEqual([r.status, r.code], ['failed', 'new-chat-button-missing']);
  assert.equal((await getAgent(id)).conversationUrl, OLD);
  assert.equal((await getAgent(id)).review, null);
});

test('rollover: send clicked but not verified → review required, never resent', async () => {
  const id = await freshAgent();
  await patchSettings({ liveEnabled: true });
  const t = fakeTab({
    collect: () => ({ status: 'ok', clicked: true, replies: ['r1'] }),
    send: () => ({ status: 'unverified', code: 'unknown-outcome', clicked: true, evidence: {} }),
  });
  const r = await engine.rollover(id, { buildText: build }, t.adapter);
  assert.equal(r.status, 'unknown');
  assert.equal(t.calls.filter((c) => c.mode === 'rollover-send').length, 1);
  assert.ok((await getAgent(id)).review, 'review flag set');
});
