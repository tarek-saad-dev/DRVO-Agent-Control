import test from 'node:test';
import assert from 'node:assert/strict';
import { isReadyForNextPrompt } from '../../src/lib/readiness.js';

const url = 'https://chatgpt.com/g/g-p-test/c/test-conversation';
const agent = { id: 'test', targetId: 'chatgpt', tabId: 10, conversationUrl: url };

test('readiness queries only the exact bound conversation and fails closed on missing evidence', async () => {
  const tab = { id: 10, url, status: 'complete' };
  const adapter = {
    getTab: async () => tab,
    findTabsByCanonicalUrl: async () => [],
    hasPermission: async () => true,
    runInTab: async (id, fn, [mode, cfg]) => {
      assert.equal(id, 10);
      assert.equal(mode, 'readiness');
      assert.equal(cfg.expectedPath, new URL(url).pathname);
      return 'READY';
    },
  };
  const deps = { adapter, getAgent: async () => agent, isBusy: () => false };
  assert.equal(await isReadyForNextPrompt(agent.id, deps), 'READY');
  assert.equal(await isReadyForNextPrompt(agent.id, { ...deps, isBusy: () => true }), 'NOT_READY');
  assert.equal(await isReadyForNextPrompt(agent.id, { ...deps, getAgent: async () => ({ ...agent, review: {} }) }), 'NOT_READY');
  adapter.hasPermission = async () => false;
  assert.equal(await isReadyForNextPrompt(agent.id, deps), 'UNKNOWN');
  adapter.hasPermission = async () => true;
  adapter.runInTab = async () => { throw Error('Context invalidated'); };
  assert.equal(await isReadyForNextPrompt(agent.id, deps), 'UNKNOWN');
  adapter.runInTab = () => assert.fail('must not inspect another conversation');
  tab.url = 'https://chatgpt.com/c/different-test';
  assert.equal(await isReadyForNextPrompt(agent.id, deps), 'UNKNOWN');
});

test('v0.2.5: sampleReadiness returns fixed reason codes (no page text)', async () => {
  const { sampleReadiness } = await import('../../src/lib/readiness.js');
  const tab = { id: 10, url, status: 'complete' };
  const adapter = {
    getTab: async () => tab, findTabsByCanonicalUrl: async () => [], hasPermission: async () => true,
    runInTab: async (id, fn, [mode, cfg]) => { assert.equal(cfg.detail, true); return { status: 'NOT_READY', reason: 'response-in-progress' }; },
  };
  const deps = { adapter, getAgent: async () => agent, isBusy: () => false };
  assert.deepEqual(await sampleReadiness(agent.id, deps), { status: 'NOT_READY', reason: 'response-in-progress' });
  assert.deepEqual(await sampleReadiness(agent.id, { ...deps, isBusy: () => true }), { status: 'NOT_READY', reason: 'submission-in-progress' });
  adapter.runInTab = async () => 'READY'; // older string form still accepted
  assert.deepEqual(await sampleReadiness(agent.id, deps), { status: 'READY', reason: null });
  tab.discarded = true;
  assert.deepEqual(await sampleReadiness(agent.id, deps), { status: 'NOT_READY', reason: 'tab-discarded' });
});
