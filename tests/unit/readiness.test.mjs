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

test('Freebuff readiness uses the normalized thread path and Freebuff selectors', async () => {
  const { sampleReadiness } = await import('../../src/lib/readiness.js');
  const fbUrl = 'https://freebuff.com/?thread=fb-thread_1&project=p';
  const fb = { id: 'fb', targetId: 'freebuff', tabId: 11, conversationUrl: 'https://freebuff.com/?thread=fb-thread_1' };
  const tab = { id: 11, url: fbUrl, status: 'complete' };
  const adapter = {
    getTab: async () => tab, findTabsByCanonicalUrl: async () => [], hasPermission: async () => true,
    runInTab: async (id, fn, [mode, cfg]) => {
      assert.equal(mode, 'readiness');
      assert.equal(cfg.expectedPath, '/?thread=fb-thread_1');
      assert.equal(cfg.expectedOrigin, 'https://freebuff.com');
      assert.ok(cfg.selectors.composer.includes('[data-composer-input]'));
      assert.equal(cfg.selectors.replyBody, '.run-answer .prose');
      return 'READY';
    },
  };
  assert.deepEqual(await sampleReadiness(fb.id, { adapter, getAgent: async () => fb, isBusy: () => false }), { status: 'READY', reason: null });
});

test('Gemini readiness uses /app/<id> and Gemini selectors with container turn identity', async () => {
  const { sampleReadiness } = await import('../../src/lib/readiness.js');
  const gUrl = 'https://gemini.google.com/app/7fdd80458ec3afc4?hl=ar';
  const g = { id: 'g', targetId: 'gemini', tabId: 12, conversationUrl: 'https://gemini.google.com/app/7fdd80458ec3afc4' };
  const tab = { id: 12, url: gUrl, status: 'complete' };
  const adapter = {
    getTab: async () => tab, findTabsByCanonicalUrl: async () => [], hasPermission: async () => true,
    runInTab: async (id, fn, [mode, cfg]) => {
      assert.equal(mode, 'readiness');
      assert.equal(cfg.expectedPath, '/app/7fdd80458ec3afc4');
      assert.equal(cfg.expectedOrigin, 'https://gemini.google.com');
      assert.ok(cfg.selectors.composer.includes('rich-textarea .ql-editor[contenteditable="true"][role="textbox"]'));
      assert.equal(cfg.selectors.replyBody, '.markdown.markdown-main-panel');
      assert.equal(cfg.selectors.turnIdentity[0].sel, '.conversation-container[id]');
      assert.ok(cfg.selectors.composerRoot.includes('input-area-v2'));
      return 'READY';
    },
  };
  assert.deepEqual(await sampleReadiness(g.id, { adapter, getAgent: async () => g, isBusy: () => false }), { status: 'READY', reason: null });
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

test('relay readiness propagates only bounded opaque aliases for the latest user turn', async () => {
  const { sampleReadiness } = await import('../../src/lib/readiness.js');
  const tab = { id: 10, url, status: 'complete' };
  const adapter = {getTab:async()=>tab,findTabsByCanonicalUrl:async()=>[],hasPermission:async()=>true,
    runInTab:async()=>({status:'READY',latestUserTurnId:'stable',latestUserTurnAliases:['stable','optimistic',null,17],latestAssistantTurnId:'reply',latestAssistantTurnAliases:['reply','reply-optimistic','']})};
  const deps={adapter,getAgent:async()=>agent,isBusy:()=>false,turnIdentity:true};
  assert.deepEqual(await sampleReadiness(agent.id,deps),{status:'READY',reason:null,latestUserTurnId:'stable',latestUserTurnAliases:['stable','optimistic'],latestAssistantTurnId:'reply',latestAssistantTurnAliases:['reply','reply-optimistic']});
  assert.deepEqual(await sampleReadiness(agent.id,{...deps,turnIdentity:false}),{status:'READY',reason:null});
});
