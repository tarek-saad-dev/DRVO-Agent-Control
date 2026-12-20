import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyUrl, sameConversation, pagePathForUrl, isLiveTarget, checkSubmissionPolicy, permissionPatternFor, DEFAULT_SETTINGS, LIMITS, canOrchestrate, canReadResponseText } from '../../src/lib/policy.js';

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

test('classifies Freebuff conversation URLs by ?thread, ignores project/query/hash', () => {
  const c = classifyUrl('https://freebuff.com/?thread=abc_DEF-123&project=my-project#bottom');
  assert.equal(c.ok, true);
  assert.equal(c.targetId, 'freebuff');
  assert.equal(c.live, true);
  assert.equal(c.conversationId, 'abc_DEF-123');
  assert.equal(c.canonicalUrl, 'https://freebuff.com/?thread=abc_DEF-123');
  assert.equal(c.pagePath, '/?thread=abc_DEF-123');
  assert.equal(pagePathForUrl(c.canonicalUrl), '/?thread=abc_DEF-123');
  assert.equal(pagePathForUrl('https://freebuff.com/?project=p&thread=abc_DEF-123'), '/?thread=abc_DEF-123');
  assert.ok(sameConversation(c, 'https://freebuff.com/?thread=abc_DEF-123&project=other'));
  assert.ok(!sameConversation(c, 'https://freebuff.com/?thread=other'));
  assert.ok(!sameConversation(c, 'https://chatgpt.com/c/abc_DEF-123'));
  assert.equal(isLiveTarget('freebuff'), true);
  for (const bad of ['https://freebuff.com/', 'https://freebuff.com/?thread=', 'https://freebuff.com/?thread=bad!.id', 'https://freebuff.com/chat?thread=abc', 'http://freebuff.com/?thread=abc', 'https://freebuff.com.evil.example/?thread=abc']) {
    const r = classifyUrl(bad);
    assert.equal(r.ok, false, bad);
    assert.equal(r.reason, bad.startsWith('http://') || bad.includes('evil') ? 'site-not-allowed' : 'not-a-conversation', bad);
  }
  assert.equal(pagePathForUrl('https://chatgpt.com/c/6751a2b3-1111-2222-3333-444455556666'), '/c/6751a2b3-1111-2222-3333-444455556666');
});

test('classifies Gemini conversation URLs by /app/<hex id>', () => {
  const c = classifyUrl('https://gemini.google.com/app/7fdd80458ec3afc4?hl=en#top');
  assert.equal(c.ok, true);
  assert.equal(c.targetId, 'gemini');
  assert.equal(c.live, true);
  assert.equal(c.conversationId, '7fdd80458ec3afc4');
  assert.equal(c.canonicalUrl, 'https://gemini.google.com/app/7fdd80458ec3afc4');
  assert.equal(pagePathForUrl('https://gemini.google.com/app/7fdd80458ec3afc4?hl=ar'), '/app/7fdd80458ec3afc4');
  assert.ok(sameConversation(c, 'https://gemini.google.com/app/7fdd80458ec3afc4?hl=ar'));
  assert.ok(!sameConversation(c, 'https://gemini.google.com/app/a578ea56b82d1848'));
  assert.equal(isLiveTarget('gemini'), true);
  assert.equal(canReadResponseText('gemini'), true);
  assert.equal(canOrchestrate('gemini'), false);
  for (const bad of ['https://gemini.google.com/app', 'https://gemini.google.com/app/', 'https://gemini.google.com/app/xyz', 'https://gemini.google.com/', 'http://gemini.google.com/app/7fdd80458ec3afc4', 'https://gemini.google.com.evil.example/app/7fdd80458ec3afc4']) {
    const r = classifyUrl(bad);
    assert.equal(r.ok, false, bad);
    assert.equal(r.reason, bad.startsWith('http://') || bad.includes('evil') ? 'site-not-allowed' : 'not-a-conversation', bad);
  }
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
