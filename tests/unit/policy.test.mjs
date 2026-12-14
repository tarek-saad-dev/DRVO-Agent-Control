import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyUrl, checkSubmissionPolicy, permissionPatternFor, DEFAULT_SETTINGS, LIMITS, canOrchestrate, canReadResponseText } from '../../src/lib/policy.js';

test('classifies ChatGPT conversation URLs', () => {
  const c = classifyUrl('https://chatgpt.com/c/6751a2b3-1111-2222-3333-444455556666?model=x#y');
  assert.equal(c.ok, true);
  assert.equal(c.targetId, 'chatgpt');
  assert.equal(c.live, true);
  assert.equal(c.canonicalUrl, 'https://chatgpt.com/c/6751a2b3-1111-2222-3333-444455556666');
  const g = classifyUrl('https://chatgpt.com/g/g-p-abc123-project/c/6751a2b3-1111-2222-3333-444455556666/');
  assert.equal(g.ok, true);
  assert.equal(g.conversationId, '6751a2b3-1111-2222-3333-444455556666');
});

test('rejects non-conversation and foreign URLs', () => {
  assert.equal(classifyUrl('https://chatgpt.com/').reason, 'not-a-conversation');
  assert.equal(classifyUrl('https://chatgpt.com/c/').reason, 'not-a-conversation');
  assert.equal(classifyUrl('http://chatgpt.com/c/6751a2b3-1111').reason, 'site-not-allowed');
  assert.equal(classifyUrl('https://evil.example/c/6751a2b3-1111').reason, 'site-not-allowed');
  assert.equal(classifyUrl('https://chatgpt.com.evil.example/c/6751a2b3-1111').reason, 'site-not-allowed');
  assert.equal(classifyUrl('not a url').reason, 'invalid-url');
  assert.equal(classifyUrl('http://127.0.0.1:4173/other/c/x').reason, 'not-a-conversation');
});

test('classifies mock URLs and ignores query/hash', () => {
  const c = classifyUrl('http://127.0.0.1:4173/mock/c/alpha?draft=1#x');
  assert.equal(c.ok, true);
  assert.equal(c.live, false);
  assert.equal(c.canonicalUrl, 'http://127.0.0.1:4173/mock/c/alpha');
});

test('permission pattern', () => {
  assert.equal(permissionPatternFor('https://chatgpt.com/c/abc'), 'https://chatgpt.com/*');
  assert.equal(permissionPatternFor('http://localhost:4173/mock/c/a'), 'http://localhost/*');
});

const mockAgent = { targetId: 'mock', review: null };
const liveAgent = { targetId: 'chatgpt', review: null, lastLiveSubmitAt: null };
const S = DEFAULT_SETTINGS;

test('policy: command validation', () => {
  assert.equal(checkSubmissionPolicy({ agent: mockAgent, command: '  ', settings: S, now: 0 }), 'empty-command');
  assert.equal(checkSubmissionPolicy({ agent: mockAgent, command: 'x'.repeat(LIMITS.maxCommandLength + 1), settings: S, now: 0 }), 'command-too-long');
  assert.equal(checkSubmissionPolicy({ agent: mockAgent, command: 'hi', settings: S, now: 0 }), null);
});

test('policy: unknown outcome blocks further commands', () => {
  assert.equal(checkSubmissionPolicy({ agent: { ...mockAgent, review: { reason: 'x' } }, command: 'hi', settings: S, now: 0 }), 'needs-review');
});

test('policy: live ChatGPT requires enable + per-send confirmation + rate limit', () => {
  const now = 1_000_000;
  assert.equal(checkSubmissionPolicy({ agent: liveAgent, command: 'hi', settings: S, liveConfirmed: true, now }), 'live-disabled');
  const on = { ...S, liveEnabled: true };
  assert.equal(checkSubmissionPolicy({ agent: liveAgent, command: 'hi', settings: on, liveConfirmed: false, now }), 'live-not-confirmed');
  assert.equal(checkSubmissionPolicy({ agent: liveAgent, command: 'hi', settings: on, liveConfirmed: 'true', now }), 'live-not-confirmed');
  assert.equal(checkSubmissionPolicy({ agent: liveAgent, command: 'hi', settings: on, liveConfirmed: true, now }), null);
  assert.equal(checkSubmissionPolicy({ agent: { ...liveAgent, lastLiveSubmitAt: now - 5000 }, command: 'hi', settings: on, liveConfirmed: true, now }), 'live-rate-limited');
  assert.equal(checkSubmissionPolicy({ agent: { ...liveAgent, lastLiveSubmitAt: now - 31_000 }, command: 'hi', settings: on, liveConfirmed: true, now }), null);
});

test('orchestration stays mock-only; response reading is bounded on ChatGPT (Auto Pilot)', () => {
  assert.equal(canOrchestrate('mock'), true);
  assert.equal(canOrchestrate('chatgpt'), false);
  assert.equal(canReadResponseText('mock'), true);
  // Bounded last-reply capture after a verified cycle is the only ChatGPT read (v0.6.x Auto Pilot).
  assert.equal(canReadResponseText('chatgpt'), true);
});


test('only internally authorized prepared missions use the larger command envelope',()=>{
  const opts={agent:{targetId:'mock'},command:'x'.repeat(5000),settings:DEFAULT_SETTINGS,now:0};
  assert.equal(checkSubmissionPolicy(opts),'command-too-long');
  assert.equal(checkSubmissionPolicy({...opts,preparedMission:true}),null);
  assert.equal(checkSubmissionPolicy({...opts,preparedMission:true,command:'x'.repeat(120001)}),'command-too-long');
  assert.equal(checkSubmissionPolicy({...opts,preparedMission:true,agent:{targetId:'chatgpt'},liveConfirmed:true}),'live-disabled');
});
